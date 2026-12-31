import { randomBytes, randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { buildCouncilReadout, type Council, type CouncilReadout } from '@councilit/shared';
import { hashToken, type HubAuthService, type WarRoomUser } from '../auth.js';
import { renderReadoutPdf } from '../pdf.js';
import type { CouncilStore, ShareLinkRecord } from '../store.js';

const SHARE_WINDOW_MS = 60_000, SHARE_MAX_PER_IP = 60, SHARE_MAX_TRACKED_IPS = 1000;
const SHARE_TOKEN_RE = /^ci_share_[A-Za-z0-9_-]{24,64}$/;

export interface ShareRouteDeps {
  auth: HubAuthService;
  store: CouncilStore;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  spaIndexPath?: string;
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function sanitizeId(id: string): string {
  return id.includes('@') ? 'participant' : id;
}

function sanitizeCouncilForShare(council: Council): Council {
  return {
    ...council,
    seats: council.seats.map((s) => ({ ...s, seatId: sanitizeId(s.seatId), displayName: sanitizeId(s.displayName) })),
    contributions: council.contributions.map((c) => ({ ...c, seatId: sanitizeId(c.seatId), actorName: undefined, externalMetadata: undefined })),
    findings: council.findings.map((f) => ({ ...f, seatId: sanitizeId(f.seatId) })),
    drafts: council.drafts.map((d) => ({ ...d, chairSeatId: sanitizeId(d.chairSeatId) })),
    attachments: [],
    handoffs: [],
    handoffTrace: [],
    startIdempotencyKey: undefined,
    startPayloadHash: undefined,
    initiatingOrchestrator: undefined,
    outcomeRetro: undefined,
    seatMetrics: {},
    accepted: council.accepted ? { ...council.accepted, ownerId: 'Council Owner', ownerName: undefined } : undefined,
  };
}

function setPublicShareHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

export function mountShareRoutes(app: Express, { auth, store, requireWarRoomUser, spaIndexPath }: ShareRouteDeps): void {
  const ipRequests = new Map<string, number[]>();

  const allowPublicShare = (clientIp: string): boolean => {
    const now = Date.now(), cutoff = now - SHARE_WINDOW_MS;
    if (ipRequests.size >= SHARE_MAX_TRACKED_IPS) {
      for (const [ip, list] of ipRequests.entries()) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (fresh.length === 0) ipRequests.delete(ip); else ipRequests.set(ip, fresh);
      }
      if (!ipRequests.has(clientIp) && ipRequests.size >= SHARE_MAX_TRACKED_IPS) return false;
    }
    const recent = (ipRequests.get(clientIp) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= SHARE_MAX_PER_IP) { ipRequests.set(clientIp, recent); return false; }
    recent.push(now);
    ipRequests.set(clientIp, recent);
    return true;
  };

  const loadAuthorizedCouncil = async (req: Request, res: Response, isMutation = false): Promise<{ user: WarRoomUser; council: Council } | null> => {
    const user = await requireWarRoomUser(req, res, isMutation);
    if (!user) return null;
    const council = await store.getCouncil(String(req.params.id));
    if (!council) { res.status(404).json({ error: 'not_found' }); return null; }
    if (!user.allowedWorkspaces.includes(council.workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return null; }
    return { user, council };
  };

  const resolveSharedCouncil = async (rawToken: string): Promise<{ link: ShareLinkRecord; council: Council; readout: CouncilReadout } | null> => {
    if (!SHARE_TOKEN_RE.test(rawToken)) return null;
    const link = await store.findActiveShareLinkByHash(hashToken(rawToken));
    if (!link) return null;
    const council = await store.getCouncil(link.councilId);
    if (!council || council.workspaceId !== link.workspaceId || council.dataClass === 'confidential') return null;
    const project = council.projectId ? await store.getProject(council.projectId) : null;
    const projectName = project && project.workspaceId === council.workspaceId ? project.name : null;
    const safeCouncil = sanitizeCouncilForShare(council);
    return { link, council: safeCouncil, readout: buildCouncilReadout(safeCouncil, { mode: link.mode, projectName }) };
  };

  const guardPublicShare = async (req: Request, res: Response): Promise<{ link: ShareLinkRecord; council: Council; readout: CouncilReadout } | null> => {
    setPublicShareHeaders(res);
    if (!allowPublicShare(req.ip || req.socket.remoteAddress || 'unknown')) { res.status(429).json({ error: 'rate_limited' }); return null; }
    const resolved = await resolveSharedCouncil(String(req.params.token ?? ''));
    if (!resolved) { res.status(404).json({ error: 'share_link_not_found_or_expired' }); return null; }
    return resolved;
  };

  app.post('/api/councils/:id/share-links', async (req: Request, res: Response) => {
    const ctx = await loadAuthorizedCouncil(req, res, true);
    if (!ctx) return;
    const { user, council } = ctx;
    if (council.dataClass === 'confidential') {
      res.status(403).json({ error: 'confidential_council_not_shareable', message: 'Confidential councils cannot be shared via public links.' });
      return;
    }
    if (req.body !== undefined && (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body))) {
      res.status(400).json({ error: 'invalid_body' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawMode = body.mode === undefined ? 'executive' : body.mode;
    if (rawMode !== 'executive' && rawMode !== 'dossier') { res.status(400).json({ error: 'invalid_share_mode' }); return; }
    const rawTtl = body.ttlHours === undefined ? 168 : body.ttlHours;
    if (typeof rawTtl !== 'number' || !Number.isInteger(rawTtl) || rawTtl < 1 || rawTtl > 720) {
      res.status(400).json({ error: 'invalid_ttl_hours' });
      return;
    }
    const rawToken = `ci_share_${randomBytes(24).toString('base64url')}`;
    const nowMs = Date.now();
    const record: ShareLinkRecord = {
      id: `shr_${randomUUID().slice(0, 12)}`, tokenHash: hashToken(rawToken), councilId: council.id, workspaceId: council.workspaceId,
      mode: rawMode, createdBy: user.actorId, expiresAt: new Date(nowMs + rawTtl * 3_600_000).toISOString(), revokedAt: null, createdAt: new Date(nowMs).toISOString(),
    };
    await store.saveShareLink(record);
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      id: record.id, councilId: record.councilId, mode: record.mode,
      url: `${auth.getRequestOrigin(req).replace(/\/+$/, '')}/s/${rawToken}`,
      expiresAt: record.expiresAt, createdAt: record.createdAt,
    });
  });

  app.get('/api/councils/:id/share-links', async (req: Request, res: Response) => {
    const ctx = await loadAuthorizedCouncil(req, res, false);
    if (!ctx) return;
    const links = await store.listActiveShareLinks(ctx.council.id, ctx.council.workspaceId);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ links: links.map(({ id, councilId, mode, createdBy, expiresAt, createdAt }) => ({ id, councilId, mode, createdBy, expiresAt, createdAt })) });
  });

  app.delete('/api/councils/:id/share-links/:shareId', async (req: Request, res: Response) => {
    const ctx = await loadAuthorizedCouncil(req, res, true);
    if (!ctx) return;
    const shareId = String(req.params.shareId ?? '').trim();
    if (!shareId) { res.status(400).json({ error: 'invalid_share_id' }); return; }
    if (!(await store.revokeShareLink(shareId, ctx.council.id, ctx.council.workspaceId))) { res.status(404).json({ error: 'not_found' }); return; }
    res.json({ ok: true, id: shareId });
  });

  app.get('/api/share/:token', async (req: Request, res: Response) => {
    const resolved = await guardPublicShare(req, res);
    if (!resolved) return;
    const { link, council, readout } = resolved;
    const latestDraft = council.drafts[council.drafts.length - 1] ?? null;
    res.json({
      councilId: council.id, title: council.title, status: council.status, category: council.category, mode: link.mode,
      draftVersion: latestDraft?.version ?? null, draftHash: latestDraft?.draftHash ?? null,
      acceptedAt: council.accepted?.acceptedAt ?? null, updatedAt: council.updatedAt, expiresAt: link.expiresAt,
      readoutMarkdown: readout.markdown, whatCouldChange: latestDraft?.whatCouldChange ?? null,
    });
  });

  app.get('/api/share/:token/export.md', async (req: Request, res: Response) => {
    const resolved = await guardPublicShare(req, res);
    if (!resolved) return;
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${resolved.readout.filenameSlug}.md"`);
    res.send(resolved.readout.markdown);
  });

  app.get('/api/share/:token/export.pdf', async (req: Request, res: Response) => {
    const resolved = await guardPublicShare(req, res);
    if (!resolved) return;
    try {
      const pdfBuffer = await renderReadoutPdf(resolved.council, resolved.readout);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${resolved.readout.filenameSlug}.pdf"`);
      res.send(pdfBuffer);
    } catch {
      res.status(500).json({ error: 'pdf_export_failed' });
    }
  });

  app.get('/s/:token', async (req: Request, res: Response) => {
    setPublicShareHeaders(res);
    if (!allowPublicShare(req.ip || req.socket.remoteAddress || 'unknown')) { res.status(429).type('text/plain').send('Rate limited'); return; }
    const rawToken = String(req.params.token ?? '');
    const resolved = await resolveSharedCouncil(rawToken);
    if (!resolved) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
      res.status(404).type('text/html; charset=utf-8').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Brief Unavailable</title></head><body><h1>Shared brief not found or expired</h1></body></html>');
      return;
    }
    if (spaIndexPath) {
      res.sendFile(spaIndexPath, (err) => { if (err && !res.headersSent) res.status(500).end(); });
      return;
    }
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    const encToken = encodeURIComponent(rawToken);
    res.type('text/html; charset=utf-8').send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${escapeHtml(resolved.council.title)} — Council It</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#1a1917;background:#faf8f5}pre{white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,monospace;background:#fff;border:1px solid #e2ddd5;padding:1.25rem;border-radius:8px;line-height:1.5}.bar{display:flex;gap:1rem;align-items:center;margin:1rem 0}a{color:#c86a3b}</style></head><body><h1>${escapeHtml(resolved.council.title)}</h1><div class="bar"><span>Mode: ${escapeHtml(resolved.link.mode)}</span><span>Expires: ${escapeHtml(resolved.link.expiresAt)}</span><a href="/api/share/${encToken}/export.md">Download .md</a><a href="/api/share/${encToken}/export.pdf">Download .pdf</a></div><pre>${escapeHtml(resolved.readout.markdown)}</pre></body></html>`,
    );
  });
}
