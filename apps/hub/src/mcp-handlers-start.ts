import {
  createCouncil, formatDecisionMemoryContext, MAX_ATTACHMENTS_PER_COUNCIL,
  MAX_COUNCIL_ATTACHMENTS_BYTES, normalizeVendor, ProtocolError, recallDecisionMemory,
  scanSensitiveData, sha256, type Council, type CouncilAttachment, type CreateCouncilInput,
} from '@councilit/shared';
import {
  isTruncatedPdfText, isVisionImageMime, prepareAttachmentUpload, type StoredAttachmentFile,
} from './attachments.js';
import type { AuthContext } from './auth.js';
import {
  assessChairReadiness, resolveAutonomousPanelAndChair, type AutonomousPanelPreset,
  type ChairReadinessReport, type ResolvedPanelPreset, type WorkspaceRuntimeCapabilities,
} from './byoo.js';
import { cloneUnrestrictedEvidenceFromParent } from './routes/evidence.js';
import { applyProjectDefaults, type CouncilStore } from './store.js';

const VALID_PANELS = new Set<AutonomousPanelPreset>(['auto', 'runner_cli', 'hosted_cloud', 'offline_ollama', 'manual']);

export interface McpStartPrepContext {
  store: CouncilStore;
  pdfExtractImpl?: (buf: Buffer) => Promise<string>;
  pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>;
}

export interface McpStartPrepInput {
  raw: Record<string, unknown>;
  authCtx: AuthContext;
  targetWorkspace: Council['workspaceId'];
  runtimeCaps: WorkspaceRuntimeCapabilities;
  startIdempKey?: string;
  initiatingOrchestrator?: string;
}

export type McpStartPrepResult =
  | { kind: 'pii'; message: string; acknowledgmentHash: string }
  | {
      kind: 'ready';
      council: Council;
      attachmentFiles: StoredAttachmentFile[];
      panelResolved: ResolvedPanelPreset | 'custom';
      decisionMemoryAttached: boolean;
    };

export async function computeStartChairReadiness(
  store: CouncilStore,
  council: Council,
  capabilities: WorkspaceRuntimeCapabilities,
): Promise<ChairReadinessReport> {
  const chairSeat = council.seats.find((s) => s.seatId === council.chairSeatId)!;
  const tokenStatus =
    chairSeat.wakeMode === 'byok_api' || chairSeat.wakeMode === 'push_runner'
      ? undefined
      : await store.getChairTokenReadiness(council.workspaceId, council.chairSeatId, {
          councilId: council.id,
          requiredVendor: chairSeat.vendorVerified && chairSeat.vendor !== 'custom' ? chairSeat.vendor : null,
        });
  return assessChairReadiness({ chairSeat, allowPaidCloudSeats: Boolean(council.allowPaidCloudSeats), capabilities, tokenStatus });
}

export async function prepareMcpCouncilStart(
  params: McpStartPrepInput,
  ctx: McpStartPrepContext,
): Promise<McpStartPrepResult> {
  const { raw, authCtx, targetWorkspace, runtimeCaps, startIdempKey, initiatingOrchestrator } = params;
  const hasCustomSeats = raw.seats !== undefined;
  if (hasCustomSeats && (!Array.isArray(raw.seats) || !raw.seats.every((s) => s && typeof s === 'object' && !Array.isArray(s)))) {
    throw new ProtocolError('INVALID_SEATS', 'seats must be an array of seat objects.');
  }
  if (raw.panel !== undefined && (typeof raw.panel !== 'string' || !VALID_PANELS.has(raw.panel as AutonomousPanelPreset))) {
    throw new ProtocolError('INVALID_INPUT', 'panel must be one of auto, runner_cli, hosted_cloud, offline_ollama, manual.');
  }
  if (raw.chair !== undefined && (typeof raw.chair !== 'string' || !raw.chair.trim())) {
    throw new ProtocolError('INVALID_INPUT', 'chair must be a non-empty string.');
  }
  let panelResolved: ResolvedPanelPreset | 'custom' = 'custom';
  let rawSeats: CreateCouncilInput['seats'];
  let resolvedChairSeatId: string;
  if (hasCustomSeats) {
    rawSeats = raw.seats as CreateCouncilInput['seats'];
    const explicitChair = rawSeats.find((s) => s.role === 'chair')?.seatId;
    resolvedChairSeatId = typeof raw.chairSeatId === 'string' ? raw.chairSeatId : typeof raw.chair === 'string' ? raw.chair.trim() : explicitChair ?? 'devin-council-bot';
  } else {
    const plan = resolveAutonomousPanelAndChair({
      panel: (raw.panel as AutonomousPanelPreset | undefined) ?? 'auto',
      chair: typeof raw.chair === 'string' ? raw.chair : typeof raw.chairSeatId === 'string' ? raw.chairSeatId : 'auto',
      allowPaidCloudSeats: raw.allowPaidCloudSeats === true,
      capabilities: runtimeCaps,
    });
    panelResolved = plan.panelResolved;
    rawSeats = plan.seats;
    resolvedChairSeatId = plan.chairSeatId;
  }
  const authVendor = normalizeVendor(authCtx.vendor);
  const authVerified = authCtx.scopes.includes('council:vendor_verified') && authVendor !== 'custom';
  const normalizedAuthSeat = authCtx.seatId.trim();
  const sanitizedSeats = authCtx.isGlobalAdmin
    ? rawSeats
    : rawSeats.map((s) => {
        if (!hasCustomSeats && (s.wakeMode === 'byok_api' || s.wakeMode === 'push_runner')) return s;
        return String(s.seatId ?? '').trim() === normalizedAuthSeat
          ? { ...s, seatId: normalizedAuthSeat, vendor: authVendor, vendorVerified: authVerified }
          : { ...s, vendorVerified: false };
      });
  if (raw.enableWebGrounding !== undefined && typeof raw.enableWebGrounding !== 'boolean') {
    throw new ProtocolError('INVALID_INPUT', 'enableWebGrounding must be a boolean.');
  }
  if (raw.defer_start !== undefined && typeof raw.defer_start !== 'boolean') {
    throw new ProtocolError('INVALID_INPUT', 'defer_start must be a boolean.');
  }
  if (raw.deferStart !== undefined && typeof raw.deferStart !== 'boolean') {
    throw new ProtocolError('INVALID_INPUT', 'deferStart must be a boolean.');
  }
  if (raw.includeDecisionMemory !== undefined && typeof raw.includeDecisionMemory !== 'boolean') {
    throw new ProtocolError('INVALID_INPUT', 'includeDecisionMemory must be a boolean.');
  }
  const seeded = await applyProjectDefaults(ctx.store, targetWorkspace, raw.projectId, raw.problem, raw.constraints);
  const { attachments: rawAttachments, ...restRaw } = raw;
  if (rawAttachments !== undefined && !Array.isArray(rawAttachments)) {
    throw new ProtocolError('INVALID_ATTACHMENT', 'attachments must be an array.');
  }
  if (Array.isArray(rawAttachments) && rawAttachments.length > MAX_ATTACHMENTS_PER_COUNCIL) {
    throw new ProtocolError('TOO_MANY_ATTACHMENTS', `A council can hold at most ${MAX_ATTACHMENTS_PER_COUNCIL} attachments.`);
  }
  const input: CreateCouncilInput = {
    ...(restRaw as unknown as CreateCouncilInput),
    workspaceId: targetWorkspace,
    projectId: seeded.projectId,
    ...(raw.defer_start === true || raw.deferStart === true ? { deferStart: true } : {}),
    ...(seeded.problem !== undefined ? { problem: seeded.problem } : {}),
    ...(seeded.constraints !== undefined ? { constraints: seeded.constraints } : {}),
    chairSeatId: resolvedChairSeatId,
    seats: sanitizedSeats,
  };
  const council = createCouncil(input);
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
      pdfExtractImpl: ctx.pdfExtractImpl,
      pdfRenderPagesImpl: ctx.pdfRenderPagesImpl,
    });
    if (prepared.duplicate) continue;
    totalAttachmentBytes += prepared.file.sizeBytes;
    preparedAttachments.push({ meta: prepared.meta, file: prepared.file });
    for (const derived of prepared.derivedAttachments ?? []) {
      totalAttachmentBytes += derived.file.sizeBytes;
      preparedAttachments.push(derived);
    }
  }
  let memoryContextText = '';
  if (raw.includeDecisionMemory === true && preparedAttachments.length < MAX_ATTACHMENTS_PER_COUNCIL) {
    const wsCouncils = await ctx.store.listCouncils(council.workspaceId);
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
      memoryContextText = memoryContext;
    }
  }
  const parentCouncilId = typeof raw.parent_council_id === 'string' && raw.parent_council_id.trim() ? raw.parent_council_id.trim() : undefined;
  let inheritedItems: Array<{ meta: CouncilAttachment; file: StoredAttachmentFile }> = [];
  if (parentCouncilId) {
    const inherited = await cloneUnrestrictedEvidenceFromParent({
      store: ctx.store,
      parentCouncilId,
      targetCouncilId: council.id,
      workspaceId: council.workspaceId,
      targetDataClass: council.dataClass,
      existingCount: preparedAttachments.length,
      existingTotalBytes: totalAttachmentBytes,
    });
    totalAttachmentBytes = inherited.totalBytes;
    council.parentCouncilId = inherited.parent.id;
    inheritedItems = inherited.attachments.map((meta, idx) => ({ meta, file: inherited.files[idx]! }));
  }
  const allAttachments = [...inheritedItems, ...preparedAttachments];
  council.attachments = allAttachments.map((item) => item.meta);
  council.evidenceRevision = council.attachments.length > 0 ? 1 : 0;
  const attachmentFiles: StoredAttachmentFile[] = allAttachments.map((item) => item.file);
  const scanTargets: Array<{ field: string; text: string }> = [
    { field: 'Title', text: council.title },
    { field: 'Problem', text: council.problem },
    { field: 'Constraints', text: council.constraints.join('\n') },
    { field: 'Evaluation Criteria', text: council.evaluationCriteria.join('\n') },
    ...allAttachments.map((item) => ({ field: 'Attachment Filename', text: item.file.filename })),
    ...allAttachments.flatMap((item, idx) => {
      const ref = item.meta.sourceRef;
      const parts = [ref?.repo, ref?.path, ref?.url].filter((s): s is string => Boolean(s));
      return parts.length > 0 ? [{ field: `Attachment #${idx + 1} Source`, text: parts.join(' ') }] : [];
    }),
    ...allAttachments
      .map((item, idx) => {
        const rawText =
          !isVisionImageMime(item.file.mimeType) && item.file.mimeType !== 'application/pdf'
            ? item.file.dataBytes.toString('utf8').replace(/\u0000/g, '')
            : item.file.extractedText;
        return rawText ? { field: `Attachment #${idx + 1}`, text: rawText } : null;
      })
      .filter((x): x is { field: string; text: string } => x !== null),
    ...(startIdempKey ? [{ field: 'Idempotency Key', text: startIdempKey }] : []),
    ...(initiatingOrchestrator ? [{ field: 'Orchestrator', text: initiatingOrchestrator }] : []),
  ];
  const matches = scanTargets.flatMap((t) =>
    scanSensitiveData(t.text).map((m) => `${m.label} in ${t.field} (${m.preview})`),
  );
  for (let idx = 0; idx < allAttachments.length; idx += 1) {
    const f = allAttachments[idx]!.file;
    if (f.mimeType === 'application/pdf' && isTruncatedPdfText(f.extractedText)) {
      matches.push(`Truncated PDF (Unscanned Tail) in Attachment #${idx + 1}`);
    }
  }
  if (matches.length > 0) {
    const expectedAckHash = `sha256:${sha256(
      JSON.stringify({ targets: scanTargets, attachmentHashes: attachmentFiles.map((f) => f.sha256) }),
    )}`;
    const providedAckHash = typeof raw.acknowledgment_hash === 'string' ? raw.acknowledgment_hash.trim() : '';
    const directNoSideEffectsAck =
      raw.acknowledge_sensitive_data === true && !council.projectId && attachmentFiles.length === 0;
    if (providedAckHash !== expectedAckHash && !directNoSideEffectsAck) {
      const hint =
        council.projectId || attachmentFiles.length > 0
          ? `Redact or resend with acknowledgment_hash="${expectedAckHash}".`
          : `Redact or pass acknowledge_sensitive_data=true (or acknowledgment_hash="${expectedAckHash}").`;
      return {
        kind: 'pii',
        message: `Sensitive credentials or PII detected (${matches.join(', ')}). ${hint}`,
        acknowledgmentHash: expectedAckHash,
      };
    }
  }
  for (const item of preparedAttachments) item.meta.piiScreened = true;
  return { kind: 'ready', council, attachmentFiles, panelResolved, decisionMemoryAttached: Boolean(memoryContextText) };
}
