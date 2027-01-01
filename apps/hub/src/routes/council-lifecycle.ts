import type { Express, Request, Response } from 'express';
import {
  createCouncil,
  launchBriefedCouncil,
  ProtocolError,
  sha256,
  type Council,
} from '@councilit/shared';
import { isTruncatedPdfText, isVisionImageMime, MAX_EXTRACTED_TEXT_CHARS } from '../attachments.js';
import type { WarRoomUser } from '../auth.js';
import type { HostedCloudSeatRunner } from '../cloud-seats.js';
import type { CouncilStore } from '../store.js';
import type { WakeDispatcher } from '../wakes.js';
import { cloneUnrestrictedEvidenceFromParent } from './evidence.js';

const MAX_SENSITIVE_MATCHES = 50;

export interface CouncilLifecycleSensitiveMatch {
  field: string;
  kind: string;
  label: string;
  preview: string;
}

export interface CouncilLifecycleRouteDeps {
  store: CouncilStore;
  wakes: WakeDispatcher;
  cloudSeats: HostedCloudSeatRunner;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  runUserStartLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
  scanFields: (fields: Array<{ field: string; text: string }>) => CouncilLifecycleSensitiveMatch[];
  emitCouncilUpdate: (council: Council) => void;
  triggerHostedCloudAsync: (council: Council) => void;
}

export function mountCouncilLifecycleRoutes(app: Express, deps: CouncilLifecycleRouteDeps): void {
  const {
    store,
    wakes,
    cloudSeats,
    requireWarRoomUser,
    runUserStartLock,
    scanFields,
    emitCouncilUpdate,
    triggerHostedCloudAsync,
  } = deps;

  app.post('/api/councils/:id/follow-up', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    await runUserStartLock(user.email || user.actorId, async () => {
      try {
        const parentId = String(req.params.id);
        const parent = await store.getCouncil(parentId);
        if (!parent) { res.status(404).json({ error: 'not_found' }); return; }
        if (!user.allowedWorkspaces.includes(parent.workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
        const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const question = typeof rawBody.question === 'string' ? rawBody.question.trim() : '';
        if (question.length < 5) { res.status(400).json({ error: 'Follow-up question must be at least 5 characters.' }); return; }
        if (rawBody.budgetCapUsd !== undefined && (typeof rawBody.budgetCapUsd !== 'number' || !Number.isFinite(rawBody.budgetCapUsd) || rawBody.budgetCapUsd < 0)) {
          res.status(400).json({ error: 'invalid_budget_cap_usd' });
          return;
        }
        const title =
          typeof rawBody.title === 'string' && rawBody.title.trim().length >= 2
            ? rawBody.title.trim().slice(0, 120)
            : `Follow-up: ${parent.title}`.slice(0, 120);
        const depth = rawBody.deliberationDepth === 'thorough' || rawBody.deliberationDepth === 'quick'
          ? rawBody.deliberationDepth
          : (parent.deliberationDepth ?? 'quick');
        const allowWeb = parent.dataClass === 'confidential'
          ? false
          : typeof rawBody.enableWebGrounding === 'boolean'
            ? rawBody.enableWebGrounding
            : Boolean(parent.enableWebGrounding);
        const parentHasPaidSeats = parent.seats.some((s) => s.wakeMode === 'byok_api') || Boolean(parent.allowPaidCloudSeats);
        const allowPaid = rawBody.allowPaidCloudSeats === true;
        if (parentHasPaidSeats && !allowPaid) {
          res.status(400).json({
            error: 'paid_opt_in_required',
            message: 'Parent council uses paid hosted seats. Pass allowPaidCloudSeats: true to explicitly authorize spend for the follow-up council.',
          });
          return;
        }
        const userQuota = !user.isAdmin ? ((await store.getUserQuota(user.email)) ?? (await store.getUserQuotaByWorkspace(parent.workspaceId))) : null;
        if (userQuota && allowPaid && userQuota.workspaceId && userQuota.workspaceId !== parent.workspaceId) {
          res.status(403).json({ error: 'quota_workspace_mismatch', message: 'Paid introductory credits can only be used in your personal workspace.' });
          return;
        }
        if (allowPaid) {
          const dailyCap = cloudSeats.getDailySpendCapUsd();
          if ((await store.getGlobalHostedSpendLast24h()) >= dailyCap) {
            res.status(503).json({ error: 'hub_daily_spend_cap_reached', message: `Daily hosted spend limit ($${dailyCap.toFixed(2)}) reached. Please try again tomorrow.` });
            return;
          }
        }
        let budgetCapUsd = typeof rawBody.budgetCapUsd === 'number' ? rawBody.budgetCapUsd : parent.budgetCapUsd;
        if (userQuota && allowPaid) {
          const remainingCredit = Math.max(0, userQuota.creditCapUsd - userQuota.spendUsd);
          if (remainingCredit <= 0) {
            res.status(402).json({ error: 'quota_exhausted', message: `Your introductory credit allowance ($${userQuota.creditCapUsd.toFixed(2)}) has been used.`, quota: userQuota });
            return;
          }
          const requestedCap = typeof rawBody.budgetCapUsd === 'number' ? rawBody.budgetCapUsd : Math.min(parent.budgetCapUsd, userQuota.perCouncilCapUsd);
          budgetCapUsd = Math.min(requestedCap, userQuota.perCouncilCapUsd, remainingCredit);
        }

        const draftCouncil = createCouncil({
          workspaceId: parent.workspaceId,
          projectId: parent.projectId ?? null,
          parentCouncilId: parent.id,
          title,
          problem: question,
          category: parent.category,
          dataClass: parent.dataClass,
          mode: parent.mode,
          deliberationDepth: depth,
          maxRounds: parent.maxRounds,
          quorumCount: parent.quorumCount,
          budgetCapUsd: allowPaid ? budgetCapUsd : 0,
          allowPaidCloudSeats: allowPaid,
          enableWebGrounding: allowWeb,
          constraints: [...parent.constraints],
          evaluationCriteria: [...parent.evaluationCriteria],
          chairSeatId: parent.chairSeatId,
          seats: parent.seats.map((s) => ({ ...s })),
        });
        const inherited = await cloneUnrestrictedEvidenceFromParent({
          store,
          parentCouncilId: parent.id,
          targetCouncilId: draftCouncil.id,
          workspaceId: parent.workspaceId,
          targetDataClass: draftCouncil.dataClass,
        });
        draftCouncil.attachments = inherited.attachments;
        draftCouncil.evidenceRevision = inherited.attachments.length > 0 ? 1 : 0;

        const scanTargets: Array<{ field: string; text: string }> = [
          { field: 'Title', text: draftCouncil.title },
          { field: 'Question', text: question },
          { field: 'Constraints', text: draftCouncil.constraints.join('\n') },
          { field: 'Evaluation Criteria', text: draftCouncil.evaluationCriteria.join('\n') },
          ...inherited.files.map((f) => ({ field: 'Inherited Filename', text: f.filename })),
          ...inherited.attachments.flatMap((meta, idx) => {
            const ref = meta.sourceRef;
            const parts = [ref?.repo, ref?.path, ref?.url].filter((s): s is string => Boolean(s));
            return parts.length > 0 ? [{ field: `Inherited #${idx + 1} Source`, text: parts.join(' ') }] : [];
          }),
          ...inherited.files
            .map((f, idx) => {
              const rawText =
                !isVisionImageMime(f.mimeType) && f.mimeType !== 'application/pdf'
                  ? f.dataBytes.toString('utf8').replace(/\u0000/g, '')
                  : f.extractedText;
              return rawText ? { field: `Inherited #${idx + 1}`, text: rawText } : null;
            })
            .filter((x): x is { field: string; text: string } => x !== null),
        ];
        const sensitiveMatches = scanFields(scanTargets);
        for (let idx = 0; idx < inherited.files.length && sensitiveMatches.length < MAX_SENSITIVE_MATCHES; idx += 1) {
          const f = inherited.files[idx]!;
          if (f.mimeType === 'application/pdf' && isTruncatedPdfText(f.extractedText)) {
            sensitiveMatches.push({
              field: `Inherited #${idx + 1}`,
              kind: 'unscanned_truncated_pdf',
              label: 'Truncated PDF (Unscanned Tail)',
              preview: `PDF exceeded text scan cap (${MAX_EXTRACTED_TEXT_CHARS.toLocaleString('en-US')} chars)`,
            });
          }
        }
        if (sensitiveMatches.length > 0) {
          const expectedAckHash = `sha256:${sha256(
            JSON.stringify({ targets: scanTargets, attachmentHashes: inherited.attachments.map((a) => a.sha256), parentCouncilId: parent.id }),
          )}`;
          if ((typeof rawBody.acknowledgmentHash === 'string' ? rawBody.acknowledgmentHash.trim() : '') !== expectedAckHash) {
            res.status(422).json({
              error: 'sensitive_data_detected',
              message: 'Sensitive credentials or PII detected in follow-up brief or inherited evidence. Redact or resend with acknowledgmentHash.',
              matches: sensitiveMatches,
              acknowledgmentHash: expectedAckHash,
            });
            return;
          }
        }
        let quotaReserved = false;
        const quotaEmail = userQuota?.email || user.email;
        if (!user.isAdmin && userQuota) {
          const reserved = await store.reserveUserCouncilQuota({ email: quotaEmail, workspaceId: parent.workspaceId, isPaidCloud: allowPaid, maxActiveCouncils: 2, maxPerHour: 5 });
          if (!reserved.ok) {
            res.status(reserved.code === 'rate_limited_concurrent' || reserved.code === 'rate_limited_hourly' ? 429 : 402).json({ error: reserved.code });
            return;
          }
          quotaReserved = true;
        }
        let created = false;
        try {
          created = await store.createCouncilIfAbsent(draftCouncil, 'council.created', user.actorId, inherited.files);
        } catch (err) {
          if (quotaReserved) await store.refundUserCouncilQuota(quotaEmail).catch(() => undefined);
          throw err;
        }
        if (!created) {
          if (quotaReserved) await store.refundUserCouncilQuota(quotaEmail).catch(() => undefined);
          res.status(409).json({ error: 'Follow-up council conflict; retry.' });
          return;
        }
        emitCouncilUpdate(draftCouncil);
        const initialTargets = [...new Set(draftCouncil.assignments.filter((a) => a.status === 'active').map((a) => a.seatId))];
        let wakeResults: Array<{ seatId: string; channel: string; ok: boolean; detail: string }> = [];
        try {
          wakeResults = await wakes.dispatch({
            eventType: 'council.round_opened',
            council: draftCouncil,
            targetSeats: initialTargets,
            detail: `Follow-up council from ${parent.id}: ${draftCouncil.title}`,
          });
        } catch {
          wakeResults = [];
        }
        triggerHostedCloudAsync(draftCouncil);
        res.status(201).json({ council: draftCouncil, inheritedAttachmentCount: inherited.attachments.length, wakeResults });
      } catch (err) {
        const status = err instanceof ProtocolError && err.code === 'FORBIDDEN_WORKSPACE' ? 403 : err instanceof ProtocolError && err.code === 'PARENT_NOT_FOUND' ? 404 : 400;
        res.status(status).json({ error: err instanceof Error ? err.message : 'Follow-up creation failed' });
      }
    });
  });

  app.post('/api/councils/:id/launch', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    try {
      let launched: Council | null = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const council = await store.getCouncil(String(req.params.id));
        if (!council) { res.status(404).json({ error: 'not_found' }); return; }
        if (!user.allowedWorkspaces.includes(council.workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
        const prevUpdatedAt = council.updatedAt;
        const prevNextCursor = council.nextCursor;
        launchBriefedCouncil(council);
        const saved = await store.saveCouncilIfUnchanged(council, prevUpdatedAt, prevNextCursor, 'council.launched', user.actorId);
        if (saved) { launched = council; break; }
      }
      if (!launched) { res.status(409).json({ error: 'Concurrent update while launching council; retry.' }); return; }
      emitCouncilUpdate(launched);
      const initialTargets = [...new Set(launched.assignments.filter((a) => a.status === 'active').map((a) => a.seatId))];
      let wakeResults: Array<{ seatId: string; channel: string; ok: boolean; detail: string }> = [];
      try {
        wakeResults = await wakes.dispatch({
          eventType: 'council.round_opened',
          council: launched,
          targetSeats: initialTargets,
          detail: `Round 1 blind brief locked: ${launched.title}`,
        });
      } catch {
        wakeResults = [];
      }
      triggerHostedCloudAsync(launched);
      res.json({ council: launched, wakeResults });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to launch council' });
    }
  });
}
