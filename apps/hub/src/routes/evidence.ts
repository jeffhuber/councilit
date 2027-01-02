import { randomUUID } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  buildEvidenceManifest,
  MAX_ATTACHMENTS_PER_COUNCIL,
  MAX_COUNCIL_ATTACHMENTS_BYTES,
  ProtocolError,
  scanSensitiveData,
  sha256,
  triggerEvidenceReconsideration,
  type Council,
  type CouncilAttachment,
  type TriggerEvidenceReconsiderationResult,
} from '@councilit/shared';
import {
  isTruncatedPdfText,
  MAX_EXTRACTED_TEXT_CHARS,
  isVisionImageMime,
  prepareAttachmentUpload,
  type StoredAttachmentFile,
} from '../attachments.js';
import { isCookieSessionAuth, type HubAuthService, type WarRoomUser } from '../auth.js';
import { checkRoomScope, resolveReadSeat } from '../mcp.js';
import type { CouncilStore } from '../store.js';
import type { WakeDispatcher } from '../wakes.js';

const MAX_EVIDENCE_BATCH_SIZE = 20;
const NonEmptyIdListSchema = z.array(z.string().trim().min(1)).min(1);
const ReconsiderOptionsSchema = z.object({
  note: z.string().max(4000).optional(),
  seatIds: NonEmptyIdListSchema.optional(),
});
const ReconsiderEvidenceBodySchema = ReconsiderOptionsSchema.extend({
  attachmentIds: NonEmptyIdListSchema,
  acknowledgeSensitiveData: z.boolean().optional(),
  acknowledgmentHash: z.string().optional(),
}).strict();

type SensitiveMatchItem = { field: string; kind: string; label: string; preview: string };
type PiiBlockedResult = { kind: 'pii'; matches: SensitiveMatchItem[]; acknowledgmentHash: string };
type WakeDelivery = { seatId: string; channel: string; ok: boolean; detail: string };

export interface EvidenceReconsiderationSummary extends TriggerEvidenceReconsiderationResult {
  id: string;
  evidenceRevision: number;
  mode: 'critiquing' | 'synthesizing';
  attachmentIds: string[];
}

export interface EvidenceMutationDeps {
  store: CouncilStore;
  pdfExtractImpl?: (buf: Buffer) => Promise<string>;
  pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>;
}

export type AddEvidenceResult =
  | { kind: 'ok'; council: Council; added: CouncilAttachment[]; deduplicated: CouncilAttachment[]; manifest: ReturnType<typeof buildEvidenceManifest>; reconsideration?: EvidenceReconsiderationSummary }
  | PiiBlockedResult;

export type ReconsiderCouncilEvidenceResult =
  | { kind: 'ok'; council: Council; reconsideration: EvidenceReconsiderationSummary }
  | PiiBlockedResult;

function bumpUpdatedAt(prev: string): string {
  const prevMs = Date.parse(prev);
  const nowMs = Date.now();
  return new Date(Number.isFinite(prevMs) ? Math.max(nowMs, prevMs + 1) : nowMs).toISOString();
}

function authorizeWarRoomWorkspace(user: WarRoomUser, council: Council): void {
  const isGlobalKeyAdmin = user.isAdmin && !isCookieSessionAuth(user.authMethod);
  if (!isGlobalKeyAdmin && !user.allowedWorkspaces.includes(council.workspaceId)) {
    throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Forbidden workspace.');
  }
}

function parseReconsiderOptions(note: unknown, seatIds: unknown): { note?: string; seatIds?: string[] } {
  const parsed = ReconsiderOptionsSchema.safeParse({ note, seatIds });
  if (!parsed.success) throw new ProtocolError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
  return { note: parsed.data.note?.trim() || undefined, seatIds: parsed.data.seatIds };
}

function applyEvidenceReconsideration(council: Council, input: Parameters<typeof triggerEvidenceReconsideration>[1]) {
  const activeBefore = new Set(council.assignments.filter((a) => a.status === 'active').map((a) => a.id));
  const res = triggerEvidenceReconsideration(council, input);
  const revokedIds = council.assignments.filter((a) => activeBefore.has(a.id) && a.status === 'revoked').map((a) => a.id);
  const rec = council.evidenceReconsiderations?.at(-1);
  return {
    revokedIds,
    reconsideration: {
      ...res,
      id: rec?.id ?? '',
      evidenceRevision: council.evidenceRevision ?? 0,
      mode: rec?.mode ?? (res.status === 'critiquing' ? 'critiquing' : 'synthesizing'),
      attachmentIds: rec?.attachmentIds ?? input.attachmentIds,
    } satisfies EvidenceReconsiderationSummary,
  };
}

export async function notifyEvidenceReconsideration(params: {
  council: Council;
  reconsideration: EvidenceReconsiderationSummary;
  onCouncilMutated: (council: Council) => void;
  dispatchWake?: (event: Parameters<WakeDispatcher['dispatch']>[0]) => ReturnType<WakeDispatcher['dispatch']>;
  onHostedCloudTrigger?: (council: Council) => void;
}): Promise<WakeDelivery[]> {
  params.onCouncilMutated(params.council);
  let wakes: WakeDelivery[] = [];
  if (params.dispatchWake && params.reconsideration.reawakenedSeats.length > 0) {
    try {
      wakes = await params.dispatchWake({
        eventType: 'council.round_opened',
        council: params.council,
        targetSeats: params.reconsideration.reawakenedSeats,
        detail: `Evidence reconsideration (${params.reconsideration.mode}, evidence_rev=${params.reconsideration.evidenceRevision}) opened on ${params.council.id}.`,
        idempotencySalt: params.reconsideration.id ? `reconsider:${params.reconsideration.id}` : undefined,
      });
    } catch { wakes = []; }
  }
  params.onHostedCloudTrigger?.(params.council);
  return wakes;
}

export async function reconsiderCouncilEvidence(params: {
  store: CouncilStore; councilId: string; actorId: string; actorName?: string;
  attachmentIds: unknown; note?: unknown; seatIds?: unknown;
  acknowledgmentHash?: string;
  authorize: (council: Council) => void;
}): Promise<ReconsiderCouncilEvidenceResult> {
  const parsedAtts = NonEmptyIdListSchema.safeParse(params.attachmentIds);
  if (!parsedAtts.success) throw new ProtocolError('INVALID_INPUT', 'attachmentIds must be a non-empty array of strings.');
  const { note, seatIds } = parseReconsiderOptions(params.note, params.seatIds);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const council = await params.store.getCouncil(params.councilId);
    if (!council) throw new ProtocolError('NOT_FOUND', `Council '${params.councilId}' not found.`);
    params.authorize(council);
    if (note) {
      const rawMatches = scanSensitiveData(note).slice(0, 20);
      if (rawMatches.length > 0) {
        const expectedAckHash = `sha256:${sha256(JSON.stringify({ field: 'Reconsideration Note', text: note }))}`;
        if ((params.acknowledgmentHash ?? '').trim() !== expectedAckHash) {
          return { kind: 'pii', matches: rawMatches.map((m) => ({ field: 'Reconsideration Note', kind: m.kind, label: m.label, preview: m.preview })), acknowledgmentHash: expectedAckHash };
        }
      }
    }
    const prevUpdatedAt = council.updatedAt;
    const prevNextCursor = council.nextCursor;
    const { reconsideration, revokedIds } = applyEvidenceReconsideration(council, {
      actorId: params.actorId, actorName: params.actorName, attachmentIds: parsedAtts.data, note, seatIds,
    });
    if (await params.store.saveCouncilIfUnchanged(council, prevUpdatedAt, prevNextCursor, 'council.evidence_reconsidered', params.actorId)) {
      for (const asgnId of revokedIds) await params.store.revokeTokensByAssignment(asgnId).catch(() => undefined);
      return { kind: 'ok', council, reconsideration };
    }
  }
  throw new ProtocolError('CONFLICT', 'Concurrent update while triggering evidence reconsideration; retry.');
}

export async function addEvidenceBatchToCouncil(params: {
  deps: EvidenceMutationDeps;
  councilId: string;
  actorId: string;
  actorName?: string;
  rawAttachments: unknown[];
  acknowledgmentHash?: string;
  reconsider?: { note?: unknown; seatIds?: unknown };
  authorize: (council: Council) => void;
}): Promise<AddEvidenceResult> {
  if (!Array.isArray(params.rawAttachments) || params.rawAttachments.length === 0) {
    throw new ProtocolError('INVALID_ATTACHMENT', 'attachments must be a non-empty array.');
  }
  if (params.rawAttachments.length > MAX_EVIDENCE_BATCH_SIZE) {
    throw new ProtocolError('TOO_MANY_ATTACHMENTS', `Upload at most ${MAX_EVIDENCE_BATCH_SIZE} attachments per batch.`);
  }
  const reconOpts = params.reconsider ? parseReconsiderOptions(params.reconsider.note, params.reconsider.seatIds) : null;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const council = await params.deps.store.getCouncil(params.councilId);
    if (!council) throw new ProtocolError('NOT_FOUND', `Council '${params.councilId}' not found.`);
    params.authorize(council);
    if (council.status === 'accepted' || council.status === 'killed') {
      throw new ProtocolError('COUNCIL_CLOSED', `Cannot add evidence to a ${council.status} council.`);
    }
    const prevUpdatedAt = council.updatedAt;
    const prevNextCursor = council.nextCursor;
    const allowedSeatIds = council.seats.map((s) => s.seatId);
    const existingAtts = [...(council.attachments ?? [])];
    let totalBytes = existingAtts.reduce((sum, a) => sum + a.sizeBytes, 0);
    const newItems: Array<{ meta: CouncilAttachment; file: StoredAttachmentFile }> = [];
    const deduplicated: CouncilAttachment[] = [];

    for (const rawAtt of params.rawAttachments) {
      const prepared = await prepareAttachmentUpload({
        rawInput: rawAtt,
        councilId: council.id,
        workspaceId: council.workspaceId,
        dataClass: council.dataClass,
        allowedSeatIds,
        existingCount: existingAtts.length + newItems.length,
        existingTotalBytes: totalBytes,
        existingAttachments: [...existingAtts, ...newItems.map((n) => n.meta)],
        pdfExtractImpl: params.deps.pdfExtractImpl,
        pdfRenderPagesImpl: params.deps.pdfRenderPagesImpl,
      });
      if (prepared.duplicate) {
        deduplicated.push(prepared.meta);
        continue;
      }
      totalBytes += prepared.file.sizeBytes;
      newItems.push({ meta: prepared.meta, file: prepared.file });
      for (const derived of prepared.derivedAttachments ?? []) {
        totalBytes += derived.file.sizeBytes;
        newItems.push(derived);
      }
    }

    if (newItems.length === 0 && !reconOpts) {
      return { kind: 'ok', council, added: [], deduplicated, manifest: buildEvidenceManifest(council) };
    }
    if (existingAtts.length + newItems.length > MAX_ATTACHMENTS_PER_COUNCIL) {
      throw new ProtocolError('TOO_MANY_ATTACHMENTS', `A council can hold at most ${MAX_ATTACHMENTS_PER_COUNCIL} attachments.`);
    }

    const scanTargets: Array<{ field: string; text: string }> = [
      ...newItems.map((item) => ({ field: 'Attachment Filename', text: item.file.filename })),
      ...newItems.flatMap((item, idx) => {
        const ref = item.meta.sourceRef;
        const parts = [ref?.repo, ref?.path, ref?.url].filter((s): s is string => Boolean(s));
        return parts.length > 0 ? [{ field: `Attachment #${idx + 1} Source`, text: parts.join(' ') }] : [];
      }),
      ...newItems
        .map((item, idx) => {
          const rawText =
            !isVisionImageMime(item.file.mimeType) && item.file.mimeType !== 'application/pdf'
              ? item.file.dataBytes.toString('utf8').replace(/\u0000/g, '')
              : item.file.extractedText;
          return rawText ? { field: `Attachment #${idx + 1}`, text: rawText } : null;
        })
        .filter((x): x is { field: string; text: string } => x !== null),
      ...(reconOpts?.note ? [{ field: 'Reconsideration Note', text: reconOpts.note }] : []),
    ];
    const matches: Array<{ field: string; kind: string; label: string; preview: string }> = [];
    for (const t of scanTargets) {
      for (const m of scanSensitiveData(t.text)) {
        if (matches.length >= 20) break;
        matches.push({ field: t.field, kind: m.kind, label: m.label, preview: m.preview });
      }
    }
    for (let idx = 0; idx < newItems.length && matches.length < 20; idx += 1) {
      const f = newItems[idx]!.file;
      if (f.mimeType === 'application/pdf' && isTruncatedPdfText(f.extractedText)) {
        const isPageCap = /truncated at \d+ pages\]$/.test(f.extractedText ?? '');
        matches.push({
          field: `Attachment #${idx + 1}`,
          kind: 'unscanned_truncated_pdf',
          label: 'Truncated PDF (Unscanned Tail)',
          preview: isPageCap
            ? 'Scanned PDF exceeded the page rendering cap; unscanned pages remain.'
            : `PDF exceeded text scan cap (${MAX_EXTRACTED_TEXT_CHARS.toLocaleString('en-US')} chars)`,
        });
      }
    }
    if (matches.length > 0) {
      const expectedAckHash = `sha256:${sha256(
        JSON.stringify({ targets: scanTargets, attachmentHashes: newItems.map((i) => i.meta.sha256) }),
      )}`;
      if ((params.acknowledgmentHash ?? '').trim() !== expectedAckHash) {
        return { kind: 'pii', matches, acknowledgmentHash: expectedAckHash };
      }
    }

    for (const item of newItems) item.meta.piiScreened = true;
    const addedMetas = newItems.map((i) => i.meta);
    if (council.evidenceRevision === undefined) council.evidenceRevision = existingAtts.length > 0 ? 1 : 0;
    council.attachments = [...existingAtts, ...addedMetas];

    let reconsideration: EvidenceReconsiderationSummary | undefined;
    let revokedIds: string[] = [];
    if (reconOpts) {
      const reconAttachmentIds = [...new Set([...addedMetas.map((a) => a.id), ...deduplicated.map((a) => a.id)])];
      const applied = applyEvidenceReconsideration(council, {
        actorId: params.actorId, actorName: params.actorName, attachmentIds: reconAttachmentIds, note: reconOpts.note, seatIds: reconOpts.seatIds,
      });
      reconsideration = applied.reconsideration;
      revokedIds = applied.revokedIds;
    } else {
      council.evidenceRevision += 1;
      council.statusCursor = council.nextCursor++;
      council.updatedAt = bumpUpdatedAt(prevUpdatedAt);
    }

    const saved = await params.deps.store.saveCouncilIfUnchanged(
      council,
      prevUpdatedAt,
      prevNextCursor,
      reconOpts ? 'council.evidence_reconsidered' : 'council.evidence_added',
      params.actorId,
      undefined,
      newItems.length > 0 ? { added: newItems.map((i) => i.file) } : undefined,
    );
    if (saved) {
      for (const asgnId of revokedIds) await params.deps.store.revokeTokensByAssignment(asgnId).catch(() => undefined);
      return {
        kind: 'ok',
        council,
        added: addedMetas,
        deduplicated,
        manifest: buildEvidenceManifest(council),
        ...(reconsideration ? { reconsideration } : {}),
      };
    }
  }
  throw new ProtocolError('CONFLICT', 'Concurrent update while adding evidence; retry.');
}

export async function removeEvidenceFromCouncil(params: {
  store: CouncilStore;
  councilId: string;
  attachmentId: string;
  actorId: string;
  authorize: (council: Council) => void;
}): Promise<{ council: Council; removedIds: string[]; manifest: ReturnType<typeof buildEvidenceManifest> }> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const council = await params.store.getCouncil(params.councilId);
    if (!council) throw new ProtocolError('NOT_FOUND', `Council '${params.councilId}' not found.`);
    params.authorize(council);
    if (council.status !== 'briefed') {
      throw new ProtocolError('INVALID_STATE', 'Evidence can only be removed while a council is in briefed state.');
    }
    const target = (council.attachments ?? []).find((a) => a.id === params.attachmentId);
    if (!target) throw new ProtocolError('NOT_FOUND', `Attachment '${params.attachmentId}' not found.`);
    const parentPdf = (council.attachments ?? []).find((a) => a.pageImagePaths?.includes(target.id));
    if (parentPdf) {
      throw new ProtocolError(
        'DERIVED_ATTACHMENT',
        `Cannot remove derived page '${target.id}' independently; remove parent '${parentPdf.id}' instead.`,
      );
    }
    const prevUpdatedAt = council.updatedAt;
    const prevNextCursor = council.nextCursor;
    const toRemove = new Set<string>([target.id, ...(target.pageImagePaths ?? [])]);
    council.attachments = (council.attachments ?? []).filter((a) => !toRemove.has(a.id));
    council.evidenceRevision = (council.evidenceRevision ?? 1) + 1;
    council.statusCursor = council.nextCursor++;
    council.updatedAt = bumpUpdatedAt(prevUpdatedAt);
    const saved = await params.store.saveCouncilIfUnchanged(
      council,
      prevUpdatedAt,
      prevNextCursor,
      'council.evidence_removed',
      params.actorId,
      undefined,
      { deletedIds: [...toRemove] },
    );
    if (saved) return { council, removedIds: [...toRemove], manifest: buildEvidenceManifest(council) };
  }
  throw new ProtocolError('CONFLICT', 'Concurrent update while removing evidence; retry.');
}

const DATA_CLASS_RANK: Record<Council['dataClass'], number> = {
  public: 0,
  personal_nonsensitive: 1,
  confidential: 2,
};

export async function cloneUnrestrictedEvidenceFromParent(params: {
  store: CouncilStore;
  parentCouncilId: string;
  targetCouncilId: string;
  workspaceId: Council['workspaceId'];
  targetDataClass: Council['dataClass'];
  existingCount?: number;
  existingTotalBytes?: number;
}): Promise<{
  parent: Council;
  attachments: CouncilAttachment[];
  files: StoredAttachmentFile[];
  totalBytes: number;
}> {
  const parent = await params.store.getCouncil(params.parentCouncilId);
  if (!parent) {
    throw new ProtocolError('PARENT_NOT_FOUND', `Parent council '${params.parentCouncilId}' was not found.`);
  }
  if (parent.workspaceId !== params.workspaceId) {
    throw new ProtocolError('FORBIDDEN_WORKSPACE', `Parent council '${params.parentCouncilId}' belongs to another workspace.`);
  }
  if (DATA_CLASS_RANK[params.targetDataClass] < DATA_CLASS_RANK[parent.dataClass]) {
    throw new ProtocolError(
      'DATA_CLASS_MISMATCH',
      `Follow-up council inheriting a '${parent.dataClass}' parent council cannot downgrade dataClass to '${params.targetDataClass}'.`,
    );
  }
  // Security boundary: only inherit unrestricted evidence so seat-restricted files from the parent never leak to different seats.
  const unrestricted = (parent.attachments ?? []).filter((a) => !a.restrictedSeats);
  for (const meta of unrestricted) {
    if (DATA_CLASS_RANK[params.targetDataClass] < DATA_CLASS_RANK[meta.dataClass]) {
      throw new ProtocolError(
        'DATA_CLASS_MISMATCH',
        `Inherited attachment '${meta.filename}' (${meta.dataClass}) cannot be copied into a '${params.targetDataClass}' follow-up council.`,
      );
    }
  }
  const parentFiles = unrestricted.length > 0 ? await params.store.listAttachmentFiles(parent.id) : [];
  const fileById = new Map(parentFiles.map((f) => [f.id, f]));
  const idMap = new Map<string, string>();
  for (const meta of unrestricted) {
    const src = fileById.get(meta.id);
    if (!src || src.workspaceId !== params.workspaceId) {
      throw new ProtocolError(
        'PARENT_EVIDENCE_UNAVAILABLE',
        `Parent evidence file '${meta.filename}' (${meta.id}) is unavailable for inheritance.`,
      );
    }
    idMap.set(meta.id, `att_${randomUUID().slice(0, 10)}`);
  }

  const nowIso = new Date().toISOString();
  const attachments: CouncilAttachment[] = [];
  const files: StoredAttachmentFile[] = [];
  let totalBytes = params.existingTotalBytes ?? 0;

  for (const meta of unrestricted) {
    const src = fileById.get(meta.id)!;
    const newId = idMap.get(meta.id)!;
    const remappedPages = (meta.pageImagePaths ?? []).map((pid) => idMap.get(pid)).filter((pid): pid is string => Boolean(pid));
    totalBytes += src.sizeBytes;
    attachments.push({
      ...structuredClone(meta),
      id: newId,
      councilId: params.targetCouncilId,
      dataClass: params.targetDataClass,
      restrictedSeats: null,
      piiScreened: meta.piiScreened,
      pageImagePaths: remappedPages,
      createdAt: nowIso,
    });
    files.push({
      ...src,
      id: newId,
      councilId: params.targetCouncilId,
      workspaceId: params.workspaceId,
      createdAt: nowIso,
    });
  }

  // Only carry forward an explicitly owner-accepted decision, and always as an untrusted attachment (never authoritative owner prompt).
  const acceptedDraft = parent.accepted
    ? parent.drafts.find((d) => d.draftHash === parent.accepted?.draftHash)
    : undefined;
  if (acceptedDraft?.markdown) {
    const summaryText = [
      `# Prior Accepted Decision (${parent.id}: ${parent.title})`,
      `Accepted Draft v${acceptedDraft.version} (${acceptedDraft.draftHash})`,
      '',
      acceptedDraft.markdown,
    ].join('\n');
    const summaryBytes = Buffer.from(summaryText, 'utf8');
    const summaryId = `att_${randomUUID().slice(0, 10)}`;
    totalBytes += summaryBytes.length;
    attachments.push({
      id: summaryId,
      councilId: params.targetCouncilId,
      filename: `prior-decision-${parent.id}.md`,
      mimeType: 'text/markdown',
      sizeBytes: summaryBytes.length,
      sha256: `sha256:${sha256(summaryBytes.toString('utf8'))}`,
      dataClass: params.targetDataClass,
      restrictedSeats: null,
      piiScreened: true,
      pageImagePaths: [],
      exifStripped: false,
      tier: 'required',
      evidenceStatus: 'ready',
      sourceRef: { type: 'upload', path: `council:${parent.id}/draft-v${acceptedDraft.version}` },
      createdAt: nowIso,
    });
    files.push({
      id: summaryId,
      councilId: params.targetCouncilId,
      workspaceId: params.workspaceId,
      filename: `prior-decision-${parent.id}.md`,
      mimeType: 'text/markdown',
      sizeBytes: summaryBytes.length,
      sha256: `sha256:${sha256(summaryBytes.toString('utf8'))}`,
      dataBytes: summaryBytes,
      extractedText: summaryText,
      exifStripped: false,
      createdAt: nowIso,
    });
  }

  const totalCount = (params.existingCount ?? 0) + attachments.length;
  if (totalCount > MAX_ATTACHMENTS_PER_COUNCIL) {
    throw new ProtocolError('TOO_MANY_ATTACHMENTS', `Inherited + new attachments exceed the ${MAX_ATTACHMENTS_PER_COUNCIL}-file cap.`);
  }
  if (totalBytes > MAX_COUNCIL_ATTACHMENTS_BYTES) {
    throw new ProtocolError('ATTACHMENTS_TOO_LARGE', `Inherited + new attachments exceed the ${Math.round(MAX_COUNCIL_ATTACHMENTS_BYTES / (1024 * 1024))} MB council cap.`);
  }
  return { parent, attachments, files, totalBytes };
}

export interface EvidenceRouteDeps {
  auth: HubAuthService;
  store: CouncilStore;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  wakes?: WakeDispatcher;
  onCouncilMutated: (council: Council) => void;
  onHostedCloudTrigger?: (council: Council) => void;
  pdfExtractImpl?: (buf: Buffer) => Promise<string>;
  pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>;
}

const EVIDENCE_CONFLICT_CODES = new Set(['CONFLICT', 'INVALID_STATE', 'COUNCIL_PAUSED', 'COUNCIL_CLOSED', 'MAX_ROUNDS_REACHED']);

function mapEvidenceHttpStatus(err: unknown): number {
  if (!(err instanceof ProtocolError)) return 400;
  if (err.code === 'NOT_FOUND') return 404;
  if (err.code === 'FORBIDDEN_WORKSPACE') return 403;
  return EVIDENCE_CONFLICT_CODES.has(err.code) ? 409 : 400;
}

export function mountEvidenceRoutes(app: Express, deps: EvidenceRouteDeps): void {
  const jsonParser = express.json({ limit: '72mb' });
  const rawBinaryParser = express.raw({ limit: '52mb', type: () => true });
  const notifyReconsideration = (council: Council, reconsideration: EvidenceReconsiderationSummary) =>
    notifyEvidenceReconsideration({
      council,
      reconsideration,
      onCouncilMutated: deps.onCouncilMutated,
      dispatchWake: deps.wakes ? (ev) => deps.wakes!.dispatch(ev) : undefined,
      onHostedCloudTrigger: deps.onHostedCloudTrigger,
    });

  app.get('/api/councils/:id/evidence', async (req: Request, res: Response) => {
    const warRoomUser = await deps.auth.authenticateWarRoom(req);
    const seatAuth = warRoomUser ? null : await deps.auth.authenticateRequest(req);
    if (!warRoomUser && !seatAuth) { res.status(401).json({ error: 'auth_required' }); return; }
    if (seatAuth && !seatAuth.scopes.includes('council:read')) { res.status(403).json({ error: 'forbidden_scope' }); return; }
    const council = await deps.store.getCouncil(String(req.params.id));
    if (!council) { res.status(404).json({ error: 'not_found' }); return; }
    let seatFilter: string | undefined;
    let stripAllRestricted = false;
    if (warRoomUser) {
      if (!warRoomUser.allowedWorkspaces.includes(council.workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
    } else if (seatAuth) {
      try { checkRoomScope(seatAuth, council, 'read'); }
      catch (err) { res.status(403).json({ error: err instanceof ProtocolError ? err.code.toLowerCase() : 'forbidden_seat' }); return; }
      if (!seatAuth.isGlobalAdmin) {
        const resolved = resolveReadSeat(council, seatAuth);
        if (resolved.allowUnseatedObserver) stripAllRestricted = true;
        else seatFilter = resolved.seatId;
      }
    }
    const manifestSource = stripAllRestricted
      ? { ...council, attachments: (council.attachments ?? []).filter((a) => !a.restrictedSeats) }
      : council;
    const manifest = buildEvidenceManifest(manifestSource, seatFilter);
    res.json({ evidenceRevision: manifest.evidenceRevision, manifest });
  });

  app.post('/api/councils/:id/evidence', async (req: Request, res: Response) => {
    const user = await deps.requireWarRoomUser(req, res, true);
    if (!user) return;
    await new Promise<void>((resolve, reject) => jsonParser(req, res, (err) => (err ? reject(err) : resolve()))).catch((err) => {
      res.status(413).json({ error: err instanceof Error ? err.message : 'Payload too large' });
    });
    if (res.headersSent) return;
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.reconsider !== undefined && typeof body.reconsider !== 'boolean') {
        throw new ProtocolError('INVALID_INPUT', 'reconsider must be a boolean.');
      }
      const rawAtts = Array.isArray(body.attachments) ? body.attachments : body.attachment ? [body.attachment] : [];
      const result = await addEvidenceBatchToCouncil({
        deps: { store: deps.store, pdfExtractImpl: deps.pdfExtractImpl, pdfRenderPagesImpl: deps.pdfRenderPagesImpl },
        councilId: String(req.params.id),
        actorId: user.actorId,
        actorName: user.name || user.email,
        rawAttachments: rawAtts,
        acknowledgmentHash: typeof body.acknowledgmentHash === 'string' ? body.acknowledgmentHash : undefined,
        reconsider: body.reconsider === true ? { note: body.note, seatIds: body.seatIds } : undefined,
        authorize: (c) => authorizeWarRoomWorkspace(user, c),
      });
      if (result.kind === 'pii') {
        res.status(422).json({
          error: 'sensitive_data_detected',
          message: 'Sensitive credentials or PII detected in uploaded evidence. Redact or resend with acknowledgmentHash.',
          matches: result.matches,
          acknowledgmentHash: result.acknowledgmentHash,
        });
        return;
      }
      const wakeResults = result.reconsideration ? await notifyReconsideration(result.council, result.reconsideration) : undefined;
      if (!result.reconsideration) deps.onCouncilMutated(result.council);
      res.status(201).json({
        evidenceRevision: result.manifest.evidenceRevision,
        added: result.added,
        deduplicated: result.deduplicated,
        manifest: result.manifest,
        ...(result.reconsideration ? { council: result.council, reconsideration: result.reconsideration, wakeResults } : {}),
      });
    } catch (err) {
      res.status(mapEvidenceHttpStatus(err)).json({ error: err instanceof Error ? err.message : 'Failed to upload evidence' });
    }
  });

  app.post('/api/councils/:id/evidence/reconsider', async (req: Request, res: Response) => {
    const user = await deps.requireWarRoomUser(req, res, true);
    if (!user) return;
    const parsed = ReconsiderEvidenceBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') || 'Invalid request body' });
      return;
    }
    try {
      const result = await reconsiderCouncilEvidence({
        store: deps.store,
        councilId: String(req.params.id),
        actorId: user.actorId,
        actorName: user.name || user.email,
        attachmentIds: parsed.data.attachmentIds,
        note: parsed.data.note,
        seatIds: parsed.data.seatIds,
        acknowledgmentHash: parsed.data.acknowledgmentHash,
        authorize: (c) => authorizeWarRoomWorkspace(user, c),
      });
      if (result.kind === 'pii') {
        res.status(422).json({
          error: 'sensitive_data_detected',
          message: 'Sensitive credentials or PII detected in reconsideration note. Redact or resend with acknowledgmentHash.',
          matches: result.matches,
          acknowledgmentHash: result.acknowledgmentHash,
        });
        return;
      }
      const wakeResults = await notifyReconsideration(result.council, result.reconsideration);
      res.json({ council: result.council, reconsideration: result.reconsideration, wakeResults });
    } catch (err) {
      res.status(mapEvidenceHttpStatus(err)).json({ error: err instanceof Error ? err.message : 'Failed to trigger evidence reconsideration' });
    }
  });

  app.post('/api/councils/:id/evidence/raw', async (req: Request, res: Response) => {
    const user = await deps.requireWarRoomUser(req, res, true);
    if (!user) return;
    await new Promise<void>((resolve, reject) => rawBinaryParser(req, res, (err) => (err ? reject(err) : resolve()))).catch((err) => {
      res.status(413).json({ error: err instanceof Error ? err.message : 'Payload too large' });
    });
    if (res.headersSent) return;
    try {
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (buf.length === 0) throw new ProtocolError('INVALID_ATTACHMENT', 'Binary upload body cannot be empty.');
      const rawFn = String(req.header('x-filename') ?? 'attachment.bin');
      let filename = rawFn;
      try { filename = decodeURIComponent(rawFn); } catch { throw new ProtocolError('INVALID_ATTACHMENT', 'Invalid URL encoding in X-Filename header.'); }
      const mimeType = String(req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      const rawTier = req.header('x-tier')?.trim();
      const tier = rawTier === 'supporting' ? 'supporting' : rawTier === 'required' ? 'required' : undefined;
      const rawSourceRef = req.header('x-source-ref')?.trim();
      let sourceRef: unknown;
      if (rawSourceRef) {
        try { sourceRef = JSON.parse(rawSourceRef); } catch { throw new ProtocolError('INVALID_ATTACHMENT', 'Invalid X-Source-Ref JSON.'); }
      }
      const result = await addEvidenceBatchToCouncil({
        deps: { store: deps.store, pdfExtractImpl: deps.pdfExtractImpl, pdfRenderPagesImpl: deps.pdfRenderPagesImpl },
        councilId: String(req.params.id),
        actorId: user.actorId,
        rawAttachments: [{ filename, mimeType, contentBase64: buf.toString('base64'), ...(tier ? { tier } : {}), ...(sourceRef ? { sourceRef } : {}) }],
        acknowledgmentHash: req.header('x-acknowledgment-hash')?.trim() || undefined,
        authorize: (c) => {
          if (!user.allowedWorkspaces.includes(c.workspaceId)) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Forbidden workspace.');
        },
      });
      if (result.kind === 'pii') {
        res.status(422).json({
          error: 'sensitive_data_detected',
          message: 'Sensitive credentials or PII detected in uploaded evidence. Redact or resend with X-Acknowledgment-Hash.',
          matches: result.matches,
          acknowledgmentHash: result.acknowledgmentHash,
        });
        return;
      }
      deps.onCouncilMutated(result.council);
      res.status(201).json({
        evidenceRevision: result.manifest.evidenceRevision,
        added: result.added,
        deduplicated: result.deduplicated,
        manifest: result.manifest,
      });
    } catch (err) {
      const status = err instanceof ProtocolError
        ? err.code === 'NOT_FOUND' ? 404 : err.code === 'FORBIDDEN_WORKSPACE' ? 403 : err.code === 'CONFLICT' ? 409 : 400
        : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to upload evidence' });
    }
  });

  app.delete('/api/councils/:id/evidence/:attachmentId', async (req: Request, res: Response) => {
    const user = await deps.requireWarRoomUser(req, res, true);
    if (!user) return;
    try {
      const result = await removeEvidenceFromCouncil({
        store: deps.store,
        councilId: String(req.params.id),
        attachmentId: String(req.params.attachmentId),
        actorId: user.actorId,
        authorize: (c) => {
          if (!user.allowedWorkspaces.includes(c.workspaceId)) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Forbidden workspace.');
        },
      });
      deps.onCouncilMutated(result.council);
      res.json({ evidenceRevision: result.manifest.evidenceRevision, removedIds: result.removedIds, manifest: result.manifest });
    } catch (err) {
      const status = err instanceof ProtocolError
        ? err.code === 'NOT_FOUND' ? 404 : err.code === 'FORBIDDEN_WORKSPACE' ? 403 : err.code === 'CONFLICT' ? 409 : 400
        : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to remove evidence' });
    }
  });
}
