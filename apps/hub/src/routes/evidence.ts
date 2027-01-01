import { randomUUID } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import {
  buildEvidenceManifest,
  MAX_ATTACHMENTS_PER_COUNCIL,
  MAX_COUNCIL_ATTACHMENTS_BYTES,
  ProtocolError,
  scanSensitiveData,
  sha256,
  type Council,
  type CouncilAttachment,
} from '@councilit/shared';
import {
  isTruncatedPdfText,
  MAX_EXTRACTED_TEXT_CHARS,
  isVisionImageMime,
  prepareAttachmentUpload,
  type StoredAttachmentFile,
} from '../attachments.js';
import type { HubAuthService, WarRoomUser } from '../auth.js';
import { checkRoomScope, resolveReadSeat } from '../mcp.js';
import type { CouncilStore } from '../store.js';

const MAX_EVIDENCE_BATCH_SIZE = 20;

export interface EvidenceMutationDeps {
  store: CouncilStore;
  pdfExtractImpl?: (buf: Buffer) => Promise<string>;
  pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>;
}

export type AddEvidenceResult =
  | {
      kind: 'ok';
      council: Council;
      added: CouncilAttachment[];
      deduplicated: CouncilAttachment[];
      manifest: ReturnType<typeof buildEvidenceManifest>;
    }
  | {
      kind: 'pii';
      matches: Array<{ field: string; kind: string; label: string; preview: string }>;
      acknowledgmentHash: string;
    };

function bumpUpdatedAt(prev: string): string {
  const prevMs = Date.parse(prev);
  const nowMs = Date.now();
  return new Date(Number.isFinite(prevMs) ? Math.max(nowMs, prevMs + 1) : nowMs).toISOString();
}

export async function addEvidenceBatchToCouncil(params: {
  deps: EvidenceMutationDeps;
  councilId: string;
  actorId: string;
  rawAttachments: unknown[];
  acknowledgmentHash?: string;
  authorize: (council: Council) => void;
}): Promise<AddEvidenceResult> {
  if (!Array.isArray(params.rawAttachments) || params.rawAttachments.length === 0) {
    throw new ProtocolError('INVALID_ATTACHMENT', 'attachments must be a non-empty array.');
  }
  if (params.rawAttachments.length > MAX_EVIDENCE_BATCH_SIZE) {
    throw new ProtocolError('TOO_MANY_ATTACHMENTS', `Upload at most ${MAX_EVIDENCE_BATCH_SIZE} attachments per batch.`);
  }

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

    if (newItems.length === 0) {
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
    council.attachments = [...existingAtts, ...addedMetas];
    council.evidenceRevision = (council.evidenceRevision ?? (existingAtts.length > 0 ? 1 : 0)) + 1;
    council.statusCursor = council.nextCursor++;
    council.updatedAt = bumpUpdatedAt(prevUpdatedAt);

    const saved = await params.deps.store.saveCouncilIfUnchanged(
      council,
      prevUpdatedAt,
      prevNextCursor,
      'council.evidence_added',
      params.actorId,
      undefined,
      { added: newItems.map((i) => i.file) },
    );
    if (saved) {
      return { kind: 'ok', council, added: addedMetas, deduplicated, manifest: buildEvidenceManifest(council) };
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
  onCouncilMutated: (council: Council) => void;
  pdfExtractImpl?: (buf: Buffer) => Promise<string>;
  pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>;
}

export function mountEvidenceRoutes(app: Express, deps: EvidenceRouteDeps): void {
  const jsonParser = express.json({ limit: '72mb' });
  const rawBinaryParser = express.raw({ limit: '52mb', type: () => true });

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
      const rawAtts = Array.isArray(body.attachments) ? body.attachments : body.attachment ? [body.attachment] : [];
      const result = await addEvidenceBatchToCouncil({
        deps: { store: deps.store, pdfExtractImpl: deps.pdfExtractImpl, pdfRenderPagesImpl: deps.pdfRenderPagesImpl },
        councilId: String(req.params.id),
        actorId: user.actorId,
        rawAttachments: rawAtts,
        acknowledgmentHash: typeof body.acknowledgmentHash === 'string' ? body.acknowledgmentHash : undefined,
        authorize: (c) => {
          if (!user.allowedWorkspaces.includes(c.workspaceId)) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Forbidden workspace.');
        },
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
