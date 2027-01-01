import type { Express, Request, Response } from 'express';
import {
  createCouncil, formatDecisionMemoryContext, MAX_ATTACHMENTS_PER_COUNCIL, MAX_COUNCIL_ATTACHMENTS_BYTES,
  ProtocolError, recallDecisionMemory, sha256, type Council, type CouncilAttachment, type WorkspaceId,
} from '@councilit/shared';
import { isTruncatedPdfText, isVisionImageMime, MAX_EXTRACTED_TEXT_CHARS, prepareAttachmentUpload, type StoredAttachmentFile } from '../attachments.js';
import type { WarRoomUser } from '../auth.js';
import type { HostedCloudSeatRunner } from '../cloud-seats.js';
import { applyProjectDefaults, type CouncilStore } from '../store.js';
import type { WakeDispatcher } from '../wakes.js';

const MAX_SENSITIVE_MATCHES = 50;

export type CouncilCreateSensitiveMatch = { field: string; kind: string; label: string; preview: string };

export interface CouncilCreateRouteDeps {
  store: CouncilStore;
  wakes: WakeDispatcher;
  cloudSeats: HostedCloudSeatRunner;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  resolveAllowedWorkspace: (user: WarRoomUser, rawWs: unknown, res: Response) => WorkspaceId | null | undefined;
  parseAttachmentJson: (req: Request, res: Response) => Promise<boolean>;
  runUserStartLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
  scanFields: (fields: Array<{ field: string; text: string }>) => CouncilCreateSensitiveMatch[];
  emitCouncilUpdate: (council: Council) => void;
  triggerHostedCloudAsync: (council: Council) => void;
  pdfExtractImpl?: (buf: Buffer) => Promise<string>;
  pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>;
}

export function mountCouncilCreateRoutes(app: Express, deps: CouncilCreateRouteDeps): void {
  const { store, wakes, cloudSeats, requireWarRoomUser, resolveAllowedWorkspace, parseAttachmentJson, runUserStartLock, scanFields, emitCouncilUpdate, triggerHostedCloudAsync, pdfExtractImpl, pdfRenderPagesImpl } = deps;

  app.post('/api/councils', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    if (!(await parseAttachmentJson(req, res))) return;
    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const requestedWs = rawBody.workspaceId === undefined ? (user.allowedWorkspaces[0] ?? 'personal') : rawBody.workspaceId;
    if (typeof requestedWs !== 'string' || !requestedWs.trim()) {
      res.status(400).json({ error: 'invalid_workspace' });
      return;
    }
    const resolvedWs = resolveAllowedWorkspace(user, requestedWs, res);
    if (!resolvedWs) return;
    if (rawBody.id !== undefined) {
      if (typeof rawBody.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(rawBody.id)) {
        res.status(400).json({ error: 'invalid_council_id' });
        return;
      }
    }
    await runUserStartLock(user.email || user.actorId, async () => {
      try {
        if (rawBody.budgetCapUsd !== undefined && (typeof rawBody.budgetCapUsd !== 'number' || !Number.isFinite(rawBody.budgetCapUsd) || rawBody.budgetCapUsd < 0)) {
          res.status(400).json({ error: 'invalid_budget_cap_usd' });
          return;
        }
        const isPaidRequest = rawBody.allowPaidCloudSeats === true;
        const userQuota = !user.isAdmin ? ((await store.getUserQuota(user.email)) ?? (await store.getUserQuotaByWorkspace(resolvedWs))) : null;
        if (userQuota && isPaidRequest && userQuota.workspaceId && userQuota.workspaceId !== resolvedWs) {
          res.status(403).json({ error: 'quota_workspace_mismatch', message: 'Paid introductory credits can only be used in your personal workspace.' });
          return;
        }
        if (isPaidRequest) {
          const dailyCap = cloudSeats.getDailySpendCapUsd();
          if ((await store.getGlobalHostedSpendLast24h()) >= dailyCap) {
            res.status(503).json({ error: 'hub_daily_spend_cap_reached', message: `Daily hosted spend limit ($${dailyCap.toFixed(2)}) reached. Please try again tomorrow.` });
            return;
          }
        }
        let effectiveBudgetCapUsd = rawBody.budgetCapUsd;
        if (userQuota && isPaidRequest) {
          const remainingCredit = Math.max(0, userQuota.creditCapUsd - userQuota.spendUsd);
          if (remainingCredit <= 0) {
            res.status(402).json({ error: 'quota_exhausted', message: `Your introductory credit allowance ($${userQuota.creditCapUsd.toFixed(2)}) has been used.`, quota: userQuota });
            return;
          }
          const requestedCap = typeof rawBody.budgetCapUsd === 'number' ? rawBody.budgetCapUsd : userQuota.perCouncilCapUsd;
          effectiveBudgetCapUsd = Math.min(requestedCap, userQuota.perCouncilCapUsd, remainingCredit);
        }
        const seeded = await applyProjectDefaults(store, resolvedWs, rawBody.projectId, rawBody.problem, rawBody.constraints);
        const rawSeats = Array.isArray(rawBody.seats) ? rawBody.seats : undefined;
        // Non-admin callers cannot self-attest vendorVerified on non-hosted seats (hosted seats verify server-side).
        const sanitizedSeats =
          !user.isAdmin && rawSeats
            ? rawSeats.map((s) =>
                s && typeof s === 'object' && !Array.isArray(s)
                  ? { ...(s as Record<string, unknown>), vendorVerified: false }
                  : s,
              )
            : rawSeats;
        const baseInput = {
          ...(rawBody as unknown as Parameters<typeof createCouncil>[0]),
          ...(effectiveBudgetCapUsd !== undefined ? { budgetCapUsd: effectiveBudgetCapUsd as number } : {}),
          ...(sanitizedSeats !== undefined ? { seats: sanitizedSeats as Parameters<typeof createCouncil>[0]['seats'] } : {}),
          workspaceId: resolvedWs,
          projectId: seeded.projectId,
          parentCouncilId: undefined,
          ...(seeded.problem !== undefined ? { problem: seeded.problem } : {}),
          ...(seeded.constraints !== undefined ? { constraints: seeded.constraints } : {}),
        };
        const council = createCouncil(baseInput);
        const rawAttachments = rawBody.attachments;
        if (rawAttachments !== undefined && !Array.isArray(rawAttachments)) {
          throw new ProtocolError('INVALID_ATTACHMENT', 'attachments must be an array.');
        }
        if (Array.isArray(rawAttachments) && rawAttachments.length > MAX_ATTACHMENTS_PER_COUNCIL) {
          throw new ProtocolError('TOO_MANY_ATTACHMENTS', `A council can hold at most ${MAX_ATTACHMENTS_PER_COUNCIL} attachments.`);
        }
        const allowedSeatIds = council.seats.map((s) => s.seatId);
        const preparedAttachments: Array<{ meta: CouncilAttachment; file: StoredAttachmentFile }> = [];
        let totalAttachmentBytes = 0;
        for (const rawAtt of (rawAttachments as unknown[]) ?? []) {
          const prepared = await prepareAttachmentUpload({
            rawInput: rawAtt,
            councilId: council.id,
            workspaceId: council.workspaceId,
            dataClass: council.dataClass,
            allowedSeatIds,
            existingCount: preparedAttachments.length,
            existingTotalBytes: totalAttachmentBytes,
            existingAttachments: preparedAttachments.map((p) => p.meta),
            pdfExtractImpl,
            pdfRenderPagesImpl,
          });
          if (prepared.duplicate) continue;
          totalAttachmentBytes += prepared.file.sizeBytes;
          preparedAttachments.push({ meta: prepared.meta, file: prepared.file });
          for (const derived of prepared.derivedAttachments ?? []) {
            totalAttachmentBytes += derived.file.sizeBytes;
            preparedAttachments.push(derived);
          }
        }
        if (rawBody.includeDecisionMemory === true && preparedAttachments.length < MAX_ATTACHMENTS_PER_COUNCIL) {
          const wsCouncils = await store.listCouncils(council.workspaceId);
          const recallPool = council.dataClass === 'public' ? wsCouncils.filter((c) => c.dataClass === 'public') : wsCouncils;
          const memoryMatches = recallDecisionMemory(recallPool, {
            workspaceId: council.workspaceId,
            projectId: council.projectId ?? undefined,
            text: [council.title, council.problem, ...council.constraints].join('\n'),
            includeConfidential: council.dataClass === 'confidential',
          });
          const memoryContext = formatDecisionMemoryContext(memoryMatches);
          if (memoryContext && totalAttachmentBytes + Buffer.byteLength(memoryContext, 'utf8') <= MAX_COUNCIL_ATTACHMENTS_BYTES) {
            const preparedMemory = await prepareAttachmentUpload({
              rawInput: {
                filename: 'decision-memory.txt',
                mimeType: 'text/plain',
                contentBase64: Buffer.from(memoryContext, 'utf8').toString('base64'),
              },
              councilId: council.id,
              workspaceId: council.workspaceId,
              dataClass: council.dataClass,
              allowedSeatIds,
              existingCount: preparedAttachments.length,
              existingTotalBytes: totalAttachmentBytes,
            });
            totalAttachmentBytes += preparedMemory.file.sizeBytes;
            preparedAttachments.push({ meta: preparedMemory.meta, file: preparedMemory.file });
          }
        }
        council.attachments = preparedAttachments.map((item) => item.meta);
        council.evidenceRevision = preparedAttachments.length > 0 ? 1 : 0;
        const scanTargets: Array<{ field: string; text: string }> = [
          { field: 'Title', text: council.title },
          { field: 'Problem', text: council.problem },
          { field: 'Constraints', text: council.constraints.join('\n') },
          { field: 'Evaluation Criteria', text: council.evaluationCriteria.join('\n') },
          ...preparedAttachments.map((item) => ({ field: 'Attachment Filename', text: item.file.filename })),
          ...preparedAttachments.flatMap((item, idx) => {
            const ref = item.meta.sourceRef;
            const parts = [ref?.repo, ref?.path, ref?.url].filter((s): s is string => Boolean(s));
            return parts.length > 0 ? [{ field: `Attachment #${idx + 1} Source`, text: parts.join(' ') }] : [];
          }),
          ...preparedAttachments
            .map((item, idx) => {
              const rawText =
                !isVisionImageMime(item.file.mimeType) && item.file.mimeType !== 'application/pdf'
                  ? item.file.dataBytes.toString('utf8').replace(/\u0000/g, '')
                  : item.file.extractedText;
              return rawText ? { field: `Attachment #${idx + 1}`, text: rawText } : null;
            })
            .filter((x): x is { field: string; text: string } => x !== null),
        ];
        const sensitiveMatches = scanFields(scanTargets);
        // Fail closed when PDF text or scanned-page rendering was truncated: unscanned tail remains in downloadable PDF bytes.
        for (let idx = 0; idx < preparedAttachments.length && sensitiveMatches.length < MAX_SENSITIVE_MATCHES; idx += 1) {
          const f = preparedAttachments[idx]!.file;
          if (f.mimeType === 'application/pdf' && isTruncatedPdfText(f.extractedText)) {
            const isPageCap = /truncated at \d+ pages\]$/.test(f.extractedText ?? '');
            sensitiveMatches.push({
              field: `Attachment #${idx + 1}`,
              kind: 'unscanned_truncated_pdf',
              label: 'Truncated PDF (Unscanned Tail)',
              preview: isPageCap
                ? 'Scanned PDF exceeded the page rendering cap; unscanned pages remain.'
                : `PDF exceeded text scan cap (${MAX_EXTRACTED_TEXT_CHARS.toLocaleString('en-US')} chars)`,
            });
          }
        }
        if (sensitiveMatches.length > 0) {
          const expectedAckHash = `sha256:${sha256(
            JSON.stringify({
              targets: scanTargets,
              attachmentHashes: preparedAttachments.map((a) => a.meta.sha256),
            }),
          )}`;
          const providedAckHash = typeof rawBody.acknowledgmentHash === 'string' ? rawBody.acknowledgmentHash.trim() : '';
          const directNoSideEffectsAck =
            rawBody.acknowledgeSensitiveData === true && !council.projectId && preparedAttachments.length === 0;
          if (providedAckHash !== expectedAckHash && !directNoSideEffectsAck) {
            res.status(422).json({
              error: 'sensitive_data_detected',
              message:
                'Sensitive credentials or PII detected in council brief or attachments. Redact before convening or resend with the returned acknowledgmentHash.',
              matches: sensitiveMatches,
              acknowledgmentHash: expectedAckHash,
            });
            return;
          }
        }
        for (const item of preparedAttachments) item.meta.piiScreened = true;
        let quotaReserved = false;
        if (!user.isAdmin && userQuota) {
          const reserved = await store.reserveUserCouncilQuota({ email: user.email, workspaceId: resolvedWs, isPaidCloud: Boolean(council.allowPaidCloudSeats), maxActiveCouncils: 2, maxPerHour: 5 });
          if (!reserved.ok) {
            if (reserved.code === 'rate_limited_concurrent' || reserved.code === 'rate_limited_hourly') {
              res.status(429).json({
                error: 'rate_limited',
                message: reserved.code === 'rate_limited_concurrent'
                  ? 'You already have 2 councils running. Wait for one to finish before starting another.'
                  : 'Hourly council limit reached (5/hr). Please wait a few minutes before starting another.',
              });
              return;
            }
            res.status(402).json({
              error: 'quota_exhausted',
              message: reserved.code === 'quota_councils_exhausted'
                ? `You have used all ${reserved.quota.maxCouncils} introductory councils.`
                : `Your introductory credit allowance ($${reserved.quota.creditCapUsd.toFixed(2)}) has been used.`,
              quota: reserved.quota,
            });
            return;
          }
          quotaReserved = reserved.reserved;
        }
        let created = false;
        try {
          created = await store.createCouncilIfAbsent(
            council,
            'council.created',
            user.actorId,
            preparedAttachments.map((item) => item.file),
          );
        } catch (createErr) {
          if (quotaReserved) await store.refundUserCouncilQuota(user.email).catch(() => undefined);
          throw createErr;
        }
        if (!created) {
          if (quotaReserved) await store.refundUserCouncilQuota(user.email).catch(() => undefined);
          res.status(409).json({ error: `Council '${council.id}' already exists.` });
          return;
        }
        emitCouncilUpdate(council);
        let wakeResults: Array<{ seatId: string; channel: string; ok: boolean; detail: string }> = [];
        if (council.status !== 'briefed') {
          const initialTargets = [
            ...new Set(council.assignments.filter((a) => a.status === 'active').map((a) => a.seatId)),
          ];
          try {
            wakeResults = await wakes.dispatch({
              eventType: 'council.round_opened',
              council,
              targetSeats: initialTargets,
              detail: `Round 1 blind brief locked: ${council.title}`,
            });
          } catch {
            wakeResults = [];
          }
          triggerHostedCloudAsync(council);
        }
        res.status(201).json({ council, wakeResults });
      } catch (err) {
        const pgCode = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
        const status =
          err instanceof ProtocolError && err.code === 'PROJECT_WORKSPACE_MISMATCH'
            ? 403
            : err instanceof ProtocolError && err.code === 'PROJECT_NOT_FOUND'
              ? 404
              : pgCode === '23503'
                ? 409
                : 400;
        res.status(status).json({ error: err instanceof Error ? err.message : 'Invalid council payload' });
      }
    });
  });
}
