import type { Express, Request, Response } from 'express';
import {
  bindDesignArtifactHtml,
  buildCouncilReadout,
  buildDesignExportFilename,
  DESIGN_SANDBOX_CSP,
  ProtocolError,
} from '@councilit/shared';
import { fetchSafeUrlEvidence, isVisionImageMime } from '../attachments.js';
import type { HubAuthService, WarRoomUser } from '../auth.js';
import { checkRoomScope, resolveReadSeat } from '../mcp.js';
import { renderReadoutPdf } from '../pdf.js';
import type { CouncilStore } from '../store.js';

export interface ExportRouteDeps {
  auth: HubAuthService;
  store: CouncilStore;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  urlFetchImpl?: typeof fetch;
  urlLookupImpl?: (host: string) => Promise<string[]>;
}

export function mountExportAndAttachmentRoutes(
  app: Express,
  { auth, store, requireWarRoomUser, urlFetchImpl, urlLookupImpl }: ExportRouteDeps,
): void {
  const urlFetchInFlight = new Map<string, number>();

  app.post('/api/attachments/fetch-url', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'url is required' });
      return;
    }
    const active = urlFetchInFlight.get(user.actorId) ?? 0;
    if (active >= 2) {
      res.status(429).json({ error: 'Too many concurrent URL fetches; wait a moment and retry.' });
      return;
    }
    urlFetchInFlight.set(user.actorId, active + 1);
    try {
      const evidence = await fetchSafeUrlEvidence(rawUrl, { fetchImpl: urlFetchImpl, lookupImpl: urlLookupImpl });
      res.json(evidence);
    } catch (err) {
      const status =
        err instanceof ProtocolError && err.code === 'FORBIDDEN_URL'
          ? 403
          : err instanceof ProtocolError && err.code === 'URL_FETCH_FAILED'
            ? 502
            : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to fetch URL evidence' });
    } finally {
      const next = (urlFetchInFlight.get(user.actorId) ?? 1) - 1;
      if (next <= 0) urlFetchInFlight.delete(user.actorId);
      else urlFetchInFlight.set(user.actorId, next);
    }
  });

  app.get('/api/councils/:id/attachments/:attachmentId', async (req: Request, res: Response) => {
    const warRoomUser = await auth.authenticateWarRoom(req);
    const seatAuth = warRoomUser ? null : await auth.authenticateRequest(req);
    if (!warRoomUser && !seatAuth) {
      res.status(401).json({ error: 'auth_required' });
      return;
    }
    if (seatAuth && !seatAuth.scopes.includes('council:read')) {
      res.status(403).json({ error: 'forbidden_scope' });
      return;
    }
    const council = await store.getCouncil(String(req.params.id));
    if (!council) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (warRoomUser) {
      if (!warRoomUser.allowedWorkspaces.includes(council.workspaceId)) {
        res.status(403).json({ error: 'forbidden_workspace' });
        return;
      }
    } else if (seatAuth) {
      try {
        checkRoomScope(seatAuth, council, 'read');
      } catch (err) {
        const code = err instanceof ProtocolError ? err.code.toLowerCase() : 'forbidden_seat';
        res.status(403).json({ error: code });
        return;
      }
    }
    const attMeta = (council.attachments ?? []).find((a) => a.id === String(req.params.attachmentId));
    if (!attMeta) {
      res.status(404).json({ error: 'attachment_not_found' });
      return;
    }
    if (seatAuth && !seatAuth.isGlobalAdmin && attMeta.restrictedSeats) {
      const { seatId: effectiveSeatId, allowUnseatedObserver } = resolveReadSeat(council, seatAuth);
      if (allowUnseatedObserver || !attMeta.restrictedSeats.includes(effectiveSeatId)) {
        res.status(403).json({ error: 'forbidden_attachment' });
        return;
      }
    }
    const file = await store.getAttachmentFile(council.id, attMeta.id);
    if (!file || file.workspaceId !== council.workspaceId) {
      res.status(404).json({ error: 'attachment_not_found' });
      return;
    }
    if (req.query.format === 'text') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Security-Policy', 'sandbox');
      res.send(file.extractedText ?? '');
      return;
    }
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    const asciiName = file.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const encodedName = encodeURIComponent(file.filename);
    const dispType = isVisionImageMime(file.mimeType) ? 'inline' : 'attachment';
    res.setHeader('Content-Disposition', `${dispType}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`);
    if (!isVisionImageMime(file.mimeType)) {
      res.setHeader('Content-Security-Policy', 'sandbox');
    }
    res.send(file.dataBytes);
  });

  const handleCouncilExport = async (req: Request, res: Response, format: 'md' | 'pdf') => {
    const user = await requireWarRoomUser(req, res);
    if (!user) return;
    const rawMode = req.query.mode === undefined ? 'executive' : String(req.query.mode);
    if (rawMode !== 'executive' && rawMode !== 'dossier') {
      res.status(400).json({ error: 'invalid_export_mode' });
      return;
    }
    const council = await store.getCouncil(String(req.params.id));
    if (!council) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (!user.allowedWorkspaces.includes(council.workspaceId)) {
      res.status(403).json({ error: 'forbidden_workspace' });
      return;
    }
    const project = council.projectId ? await store.getProject(council.projectId) : null;
    const projectName = project && project.workspaceId === council.workspaceId ? project.name : null;
    const readout = buildCouncilReadout(council, { mode: rawMode, projectName });
    res.setHeader('Cache-Control', 'no-store');
    if (format === 'md') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${readout.filenameSlug}.md"`);
      res.send(readout.markdown);
      return;
    }
    try {
      const pdfBuffer = await renderReadoutPdf(council, readout);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${readout.filenameSlug}.pdf"`);
      res.send(pdfBuffer);
    } catch {
      res.status(500).json({ error: 'pdf_export_failed' });
    }
  };

  app.get('/api/councils/:id/export.md', async (req: Request, res: Response) => {
    await handleCouncilExport(req, res, 'md');
  });

  app.get('/api/councils/:id/export.pdf', async (req: Request, res: Response) => {
    await handleCouncilExport(req, res, 'pdf');
  });

  app.get('/api/councils/:id/export.html', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res);
    if (!user) return;
    const council = await store.getCouncil(String(req.params.id));
    if (!council) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (!user.allowedWorkspaces.includes(council.workspaceId)) {
      res.status(403).json({ error: 'forbidden_workspace' });
      return;
    }
    const hasProposalParam = req.query.proposalId !== undefined;
    const proposalId = typeof req.query.proposalId === 'string' ? req.query.proposalId.trim() : '';
    if (hasProposalParam && !proposalId) {
      res.status(400).json({ error: 'invalid_proposal_id' });
      return;
    }
    let rawHtml: string | undefined;
    let label = 'draft';
    let targetSeatId: string | null = null;
    if (proposalId) {
      const contrib = council.contributions.find((c) => c.id === proposalId);
      if (!contrib) {
        res.status(404).json({ error: 'proposal_not_found' });
        return;
      }
      if (contrib.sealed) {
        res.status(403).json({ error: 'proposal_sealed' });
        return;
      }
      rawHtml = contrib.artifactHtml;
      label = contrib.seatId;
      targetSeatId = contrib.seatId;
    } else {
      const rawVer = req.query.draftVersion;
      let targetDraft: (typeof council.drafts)[number] | null = council.drafts[council.drafts.length - 1] ?? null;
      if (rawVer !== undefined) {
        const verNum = Number(rawVer);
        if (!Number.isInteger(verNum) || verNum < 1) {
          res.status(400).json({ error: 'invalid_draft_version' });
          return;
        }
        targetDraft = council.drafts.find((d) => d.version === verNum) ?? null;
      }
      rawHtml = targetDraft?.artifactHtml;
      label = targetDraft ? `draft-v${targetDraft.version}` : 'draft';
      targetSeatId = targetDraft?.chairSeatId ?? council.chairSeatId;
    }
    if (!rawHtml) {
      res.status(404).json({ error: 'design_artifact_not_found' });
      return;
    }
    const files = await store.listAttachmentFiles(council.id);
    const byId = new Map(files.map((f) => [f.id, f]));
    const bindings = (council.attachments ?? []).flatMap((att, idx) => {
      if (att.restrictedSeats && (targetSeatId === null || !att.restrictedSeats.includes(targetSeatId))) return [];
      const f = byId.get(att.id);
      const dataUri = f && f.workspaceId === council.workspaceId && isVisionImageMime(f.mimeType)
        ? `data:${f.mimeType};base64,${f.dataBytes.toString('base64')}`
        : undefined;
      return [{ index: att.restrictedSeats ? undefined : idx + 1, id: att.id, filename: att.filename, dataUri }];
    });
    let htmlOutput: string;
    try {
      htmlOutput = bindDesignArtifactHtml(rawHtml, bindings);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'invalid_design_artifact' });
      return;
    }
    const filename = buildDesignExportFilename(council.id, label);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Security-Policy', `sandbox; ${DESIGN_SANDBOX_CSP}`);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(htmlOutput);
  });
}
