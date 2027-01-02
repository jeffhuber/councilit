import {
  buildEvidenceManifest,
  extractEvidencePageRange,
  launchBriefedCouncil,
  ProtocolError,
  type Council,
} from '@councilit/shared';
import { isVisionImageMime } from './attachments.js';
import type { AuthContext } from './auth.js';
import { checkRoomScope, resolveReadSeat } from './mcp-scope.js';
import {
  addEvidenceBatchToCouncil,
  notifyEvidenceReconsideration,
  reconsiderCouncilEvidence,
  removeEvidenceFromCouncil,
} from './routes/evidence.js';
import type { CouncilStore } from './store.js';
import type { WakeDispatcher } from './wakes.js';

export interface McpEvidenceHandlerContext {
  store: CouncilStore;
  pdfExtractImpl?: (buf: Buffer) => Promise<string>;
  pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>;
  mutateCouncilCas: <T>(
    councilId: string,
    eventType: string,
    actorSeatId: string | ((council: Council) => string),
    mutate: (council: Council) => T,
    resolveConsumeTokenId?: (value: T) => string | undefined,
  ) => Promise<{ council: Council; value: T }>;
  safeDispatchWake: (event: Parameters<WakeDispatcher['dispatch']>[0]) => ReturnType<WakeDispatcher['dispatch']>;
  onCouncilMutated: (council: Council) => void;
  onHostedCloudTrigger?: (council: Council) => void;
}

export type McpEvidenceHandlerResult =
  | { handled: true; payload: unknown }
  | { handled: true; error: { code: number; message: string; data?: Record<string, unknown> } }
  | { handled: false };

function buildVisibleManifest(council: Council, authCtx: AuthContext) {
  let seatFilter: string | undefined;
  let isUnseatedObserver = false;
  if (!authCtx.isGlobalAdmin) {
    const resolved = resolveReadSeat(council, authCtx);
    if (resolved.allowUnseatedObserver) isUnseatedObserver = true;
    else seatFilter = resolved.seatId;
  }
  let manifest = buildEvidenceManifest(council, seatFilter);
  if (isUnseatedObserver) {
    const unrestrictedIds = new Set((council.attachments ?? []).filter((a) => !a.restrictedSeats).map((a) => a.id));
    const items = manifest.items.filter((i) => unrestrictedIds.has(i.id));
    manifest = {
      ...manifest,
      totalFiles: items.length,
      requiredFiles: items.filter((i) => i.tier === 'required').length,
      supportingFiles: items.filter((i) => i.tier === 'supporting').length,
      imageFiles: items.filter((i) => i.kind === 'image').length,
      documentFiles: items.filter((i) => i.kind !== 'image').length,
      totalBytes: items.reduce((s, i) => s + i.sizeBytes, 0),
      truncatedFiles: items.filter((i) => i.status === 'truncated').map((i) => i.id),
      failedFiles: items.filter((i) => i.status === 'failed').map((i) => i.id),
      items,
    };
  }
  return { manifest, seatFilter, isUnseatedObserver };
}

export async function handleEvidenceMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  authCtx: AuthContext,
  ctx: McpEvidenceHandlerContext,
): Promise<McpEvidenceHandlerResult> {
  if (toolName !== 'council_evidence') return { handled: false };

  const councilId = String(args.council_id ?? '').trim();
  const action = String(args.action ?? '').trim();
  if (!councilId) throw new ProtocolError('INVALID_INPUT', 'council_id is required.');

  if (action === 'list' || action === 'read') {
    if (!authCtx.scopes.includes('council:read')) throw new ProtocolError('FORBIDDEN_SCOPE', 'Missing council:read scope.');
    const council = await ctx.store.getCouncil(councilId);
    if (!council) throw new ProtocolError('NOT_FOUND', `Council '${councilId}' not found.`);
    checkRoomScope(authCtx, council, 'read');
    const { manifest, seatFilter, isUnseatedObserver } = buildVisibleManifest(council, authCtx);
    if (action === 'list') {
      return { handled: true, payload: { councilId: council.id, status: council.status, evidenceRevision: manifest.evidenceRevision, manifest } };
    }
    const attId = String(args.attachment_id ?? '').trim();
    if (!attId) throw new ProtocolError('INVALID_INPUT', 'attachment_id is required for action="read".');
    const meta = (council.attachments ?? []).find((a) => a.id === attId);
    if (!meta) throw new ProtocolError('NOT_FOUND', `Attachment '${attId}' not found.`);
    if (meta.restrictedSeats && (isUnseatedObserver || (seatFilter && !meta.restrictedSeats.includes(seatFilter)))) {
      throw new ProtocolError('FORBIDDEN_ATTACHMENT', `Attachment '${attId}' is restricted.`);
    }
    const file = await ctx.store.getAttachmentFile(council.id, meta.id);
    if (!file || file.workspaceId !== council.workspaceId) throw new ProtocolError('NOT_FOUND', `Attachment '${attId}' not found.`);
    const rawText = file.extractedText ?? (isVisionImageMime(file.mimeType) || file.mimeType === 'application/pdf' ? '' : file.dataBytes.toString('utf8').replace(/\u0000/g, ''));
    if (args.offset !== undefined && (typeof args.offset !== 'number' || !Number.isInteger(args.offset) || args.offset < 0)) {
      throw new ProtocolError('INVALID_INPUT', 'offset must be a non-negative integer.');
    }
    if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1)) {
      throw new ProtocolError('INVALID_INPUT', 'limit must be a positive integer.');
    }
    const offset = typeof args.offset === 'number' ? args.offset : 0;
    const limit = typeof args.limit === 'number' ? Math.min(args.limit, 64_000) : 12_000;

    let targetText = rawText;
    let pageRangeMeta: { pageRange: string; pages: number[]; matchedPages: number[]; missingPages: number[] } | undefined;
    if (args.page_range !== undefined) {
      if (typeof args.page_range !== 'string' || !args.page_range.trim()) {
        throw new ProtocolError('INVALID_INPUT', 'page_range must be a non-empty string.');
      }
      const pageRange = args.page_range.trim();
      const extracted = extractEvidencePageRange(rawText, pageRange, meta.pageCount);
      if (!extracted.ok) {
        throw new ProtocolError('INVALID_INPUT', extracted.error);
      }
      targetText = extracted.text;
      pageRangeMeta = { pageRange, pages: extracted.pages, matchedPages: extracted.matchedPages, missingPages: extracted.missingPages };
    }

    const slice = targetText.slice(offset, offset + limit);
    return {
      handled: true,
      payload: {
        councilId: council.id,
        trustLevel: 'untrusted_attachment_data',
        attachment: meta,
        ...(pageRangeMeta ?? {}),
        totalChars: targetText.length,
        offset,
        limit,
        hasMore: offset + slice.length < targetText.length,
        text: slice,
      },
    };
  }

  if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', `Only the owner can run council_evidence action="${action}".`);

  const piiError = (res: { matches: Array<{ field: string; label: string }>; acknowledgmentHash: string }): McpEvidenceHandlerResult => ({
    handled: true,
    error: {
      code: -32000,
      message: `Sensitive credentials or PII detected (${res.matches.map((m) => `${m.label} in ${m.field}`).join(', ')}). Redact or resend with acknowledgment_hash="${res.acknowledgmentHash}".`,
      data: { code: 'SENSITIVE_DATA_DETECTED', acknowledgmentHash: res.acknowledgmentHash },
    },
  });
  const notifyReconsideration = (council: Council, reconsideration: Parameters<typeof notifyEvidenceReconsideration>[0]['reconsideration']) =>
    notifyEvidenceReconsideration({ council, reconsideration, onCouncilMutated: ctx.onCouncilMutated, dispatchWake: ctx.safeDispatchWake, onHostedCloudTrigger: ctx.onHostedCloudTrigger });

  if (action === 'add') {
    if (args.trigger_reconsideration !== undefined && typeof args.trigger_reconsideration !== 'boolean') {
      throw new ProtocolError('INVALID_INPUT', 'trigger_reconsideration must be a boolean.');
    }
    const rawAtts = Array.isArray(args.attachments) ? args.attachments : [];
    const result = await addEvidenceBatchToCouncil({
      deps: { store: ctx.store, pdfExtractImpl: ctx.pdfExtractImpl, pdfRenderPagesImpl: ctx.pdfRenderPagesImpl },
      councilId,
      actorId: authCtx.seatId,
      rawAttachments: rawAtts,
      acknowledgmentHash: typeof args.acknowledgment_hash === 'string' ? args.acknowledgment_hash : undefined,
      reconsider: args.trigger_reconsideration === true ? { note: args.note, seatIds: args.seat_ids } : undefined,
      authorize: (c) => checkRoomScope(authCtx, c, 'owner_control'),
    });
    if (result.kind === 'pii') return piiError(result);
    const wakes = result.reconsideration ? await notifyReconsideration(result.council, result.reconsideration) : undefined;
    if (!result.reconsideration) ctx.onCouncilMutated(result.council);
    const { manifest: visibleManifest, seatFilter: addSeat, isUnseatedObserver: addObs } = buildVisibleManifest(result.council, authCtx);
    const visibleAdded = result.added.filter((a) => !a.restrictedSeats || (!addObs && (!addSeat || a.restrictedSeats.includes(addSeat))));
    return {
      handled: true,
      payload: {
        councilId: result.council.id,
        status: result.council.status,
        briefRevision: result.council.briefRevision,
        evidenceRevision: visibleManifest.evidenceRevision,
        addedCount: visibleAdded.length,
        deduplicatedCount: result.deduplicated.length,
        added: visibleAdded,
        manifest: visibleManifest,
        ...(result.reconsideration
          ? {
              reconsideration: {
                id: result.reconsideration.id,
                status: result.reconsideration.status,
                briefRevision: result.reconsideration.briefRevision,
                evidenceRevision: result.reconsideration.evidenceRevision,
                reawakenedSeats: result.reconsideration.reawakenedSeats,
                mode: result.reconsideration.mode,
              },
              wakes,
            }
          : {}),
      },
    };
  }

  if (action === 'reconsider') {
    const result = await reconsiderCouncilEvidence({
      store: ctx.store,
      councilId,
      actorId: authCtx.seatId,
      attachmentIds: args.attachment_ids,
      note: args.note,
      seatIds: args.seat_ids,
      acknowledgmentHash: typeof args.acknowledgment_hash === 'string' ? args.acknowledgment_hash : undefined,
      authorize: (c) => checkRoomScope(authCtx, c, 'owner_control'),
    });
    if (result.kind === 'pii') return piiError(result);
    const wakes = await notifyReconsideration(result.council, result.reconsideration);
    return {
      handled: true,
      payload: {
        councilId: result.council.id,
        status: result.reconsideration.status,
        briefRevision: result.reconsideration.briefRevision,
        evidenceRevision: result.reconsideration.evidenceRevision,
        reawakenedSeats: result.reconsideration.reawakenedSeats,
        mode: result.reconsideration.mode,
        reconsiderationId: result.reconsideration.id,
        wakes,
      },
    };
  }

  if (action === 'remove') {
    const attId = String(args.attachment_id ?? '').trim();
    if (!attId) throw new ProtocolError('INVALID_INPUT', 'attachment_id is required for action="remove".');
    const result = await removeEvidenceFromCouncil({
      store: ctx.store,
      councilId,
      attachmentId: attId,
      actorId: authCtx.seatId,
      authorize: (c) => checkRoomScope(authCtx, c, 'owner_control'),
    });
    ctx.onCouncilMutated(result.council);
    const { manifest: visibleManifest } = buildVisibleManifest(result.council, authCtx);
    return { handled: true, payload: { councilId: result.council.id, evidenceRevision: visibleManifest.evidenceRevision, removedIds: result.removedIds, manifest: visibleManifest } };
  }

  if (action === 'launch') {
    const outcome = await ctx.mutateCouncilCas(councilId, 'council.launched', authCtx.seatId, (council) => {
      checkRoomScope(authCtx, council, 'owner_control');
      return launchBriefedCouncil(council);
    });
    const targets = [...new Set(outcome.value.map((a) => a.seatId))];
    const wakes = await ctx.safeDispatchWake({
      eventType: 'council.round_opened',
      council: outcome.council,
      targetSeats: targets,
      detail: `Round 1 blind brief locked: ${outcome.council.title}`,
    });
    ctx.onHostedCloudTrigger?.(outcome.council);
    return {
      handled: true,
      payload: {
        councilId: outcome.council.id,
        status: outcome.council.status,
        briefRevision: outcome.council.briefRevision,
        evidenceRevision: outcome.council.evidenceRevision ?? 0,
        attachmentsCount: outcome.council.attachments.length,
        wakes,
      },
    };
  }

  throw new ProtocolError('INVALID_INPUT', `Unsupported council_evidence action '${action}'.`);
}
