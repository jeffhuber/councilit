import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { buildCouncilReadout, ProtocolError, WorkspaceIdSchema, type Council, type WorkspaceId } from '@councilit/shared';
import type { HubAuthService, WarRoomUser } from '../auth.js';
import {
  encryptGoogleDocsToken, exchangeRefreshToken, exportCouncilToGoogleDoc, fetchVerifiedGoogleEmail, getGoogleDocsOAuthClient,
  GoogleDocRevisionConflictError, GoogleDocsApiError, resolveWorkspaceGoogleDocsConfig, type GoogleDocsOAuthClient,
} from '../google-docs.js';
import type { CouncilStore } from '../store.js';

const STATE_COOKIE = 'ci_gdocs_state', OAUTH_TIMEOUT_MS = 15_000;
export interface GoogleDocsRouteDeps {
  auth: HubAuthService; store: CouncilStore; sessionSecret: string; sessionVerifySecrets: string[]; encryptionSecrets: string[];
  oauthFallback?: Partial<GoogleDocsOAuthClient>; fetchImpl?: typeof fetch;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  resolveAllowedWorkspace: (user: WarRoomUser, rawWs: unknown, res: Response) => WorkspaceId | null | undefined;
  mutateAuthorizedCouncilCas: <T>(user: WarRoomUser, councilId: string, eventType: string | ((c: Council) => string), mutate: (c: Council) => T) => Promise<{ council: Council; value: T } | null>;
}

const safeEq = (a: string, b: string) => { const ba = Buffer.from(a, 'utf8'), bb = Buffer.from(b, 'utf8'); return ba.length === bb.length && timingSafeEqual(ba, bb); };
const parseCookie = (header: string | undefined, name: string): string | undefined => {
  for (const part of (header ?? '').split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return part.slice(i + 1).trim(); } } }
};
const stateCookie = (v: string, maxAge: number, secure: boolean) => [`${STATE_COOKIE}=${encodeURIComponent(v)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`, ...(secure ? ['Secure'] : [])].join('; ');

export function mountGoogleDocsRoutes(app: Express, deps: GoogleDocsRouteDeps): void {
  const { auth, store, sessionSecret, sessionVerifySecrets, encryptionSecrets, oauthFallback, requireWarRoomUser, resolveAllowedWorkspace, mutateAuthorizedCouncilCas } = deps;
  const fetchFn = deps.fetchImpl ?? fetch, inFlightExports = new Set<string>();
  const expectedWorkspaceEmail = async (ws: WorkspaceId) => (process.env[`GOOGLE_DOCS_ACCOUNT_EMAIL_${ws.toUpperCase()}`] ?? '').trim().toLowerCase() || (await store.getWorkspaceGoogleAccount(ws));
  const requireAdmin = async (req: Request, res: Response, isMutation = false): Promise<WarRoomUser | null> => {
    const u = await requireWarRoomUser(req, res, isMutation);
    if (!u) return null;
    if (!(await auth.isHubAdminUser(u))) { res.status(403).json({ error: 'admin_required' }); return null; }
    return u;
  };
  const requireClient = (res: Response): GoogleDocsOAuthClient | null => {
    const c = getGoogleDocsOAuthClient(process.env, oauthFallback);
    if (!c.clientId || !c.clientSecret) { res.status(503).json({ error: 'google_docs_oauth_not_configured' }); return null; }
    return c;
  };
  const signState = (p: { state: string; workspaceId: WorkspaceId; actorId: string }) => { const enc = Buffer.from(JSON.stringify({ ...p, exp: Date.now() + 600_000 }), 'utf8').toString('base64url'); return `${enc}.${createHmac('sha256', sessionSecret).update(`gdocs-state:${enc}`).digest('base64url')}`; };
  const verifyState = (raw: string | undefined): { state: string; workspaceId: WorkspaceId; actorId: string } | null => {
    const dot = raw ? raw.lastIndexOf('.') : -1;
    if (!raw || dot <= 0) return null;
    const enc = raw.slice(0, dot), sig = raw.slice(dot + 1);
    if (!sessionVerifySecrets.some((s) => safeEq(sig, createHmac('sha256', s).update(`gdocs-state:${enc}`).digest('base64url')))) return null;
    try {
      const p = JSON.parse(Buffer.from(enc, 'base64url').toString('utf8')) as { state?: unknown; workspaceId?: unknown; actorId?: unknown; exp?: unknown };
      const ws = WorkspaceIdSchema.safeParse(p.workspaceId);
      return typeof p.state === 'string' && p.state && ws.success && typeof p.actorId === 'string' && p.actorId && typeof p.exp === 'number' && p.exp > Date.now() ? { state: p.state, workspaceId: ws.data, actorId: p.actorId } : null;
    } catch { return null; }
  };

  app.get('/auth/google/docs/start', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = await requireAdmin(req, res), client = user ? requireClient(res) : null;
    if (!user || !client) return;
    const ws = resolveAllowedWorkspace(user, req.query.workspace === undefined || req.query.workspace === '' ? (user.allowedWorkspaces[0] ?? 'personal') : req.query.workspace, res);
    if (!ws) return;
    const origin = auth.getRequestOrigin(req), state = randomBytes(20).toString('base64url'), hint = await expectedWorkspaceEmail(ws);
    const params = new URLSearchParams({ client_id: client.clientId, redirect_uri: `${origin}/auth/google/docs/callback`, response_type: 'code', scope: 'https://www.googleapis.com/auth/drive.file email', access_type: 'offline', prompt: 'consent', state, ...(hint ? { login_hint: hint } : {}) });
    res.setHeader('Set-Cookie', stateCookie(signState({ state, workspaceId: ws, actorId: user.actorId }), 600, origin.startsWith('https://')));
    res.redirect(302, `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  });

  app.get('/auth/google/docs/callback', async (req: Request, res: Response) => {
    const origin = auth.getRequestOrigin(req);
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Set-Cookie', stateCookie('', 0, origin.startsWith('https://')));
    const user = await requireAdmin(req, res), client = user ? requireClient(res) : null;
    if (!user || !client) return;
    const code = typeof req.query.code === 'string' ? req.query.code : '', state = typeof req.query.state === 'string' ? req.query.state : '';
    const parsed = verifyState(parseCookie(req.headers.cookie, STATE_COOKIE));
    if (!code || !state || !parsed || !safeEq(state, parsed.state) || !safeEq(user.actorId, parsed.actorId)) { res.status(400).json({ error: 'invalid_google_docs_oauth_state' }); return; }
    if (!user.allowedWorkspaces.includes(parsed.workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
    try {
      const tokRes = await fetchFn('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS), body: new URLSearchParams({ code, client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: `${origin}/auth/google/docs/callback`, grant_type: 'authorization_code' }) });
      const tok = tokRes.ok ? ((await tokRes.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string }) : {};
      if (!tok.refresh_token || !tok.access_token) { res.status(502).json({ error: 'google_docs_token_exchange_failed' }); return; }
      const email = await fetchVerifiedGoogleEmail(tok.access_token, fetchFn);
      if (!email) { res.status(403).json({ error: 'verified_google_email_required' }); return; }
      const expectedEmail = await expectedWorkspaceEmail(parsed.workspaceId);
      if (expectedEmail && email !== expectedEmail) { res.status(403).json({ error: 'google_account_workspace_mismatch', workspaceId: parsed.workspaceId, expectedAccount: expectedEmail }); return; }
      const existing = await store.getWorkspaceGoogleDocsAuth(parsed.workspaceId);
      await store.upsertWorkspaceGoogleDocsAuth({ workspaceId: parsed.workspaceId, accountEmail: email, encryptedRefreshToken: encryptGoogleDocsToken(tok.refresh_token, encryptionSecrets[0] ?? sessionSecret), folderId: existing?.folderId ?? null, connectedBy: user.email || user.actorId, updatedAt: new Date().toISOString() });
      res.redirect(302, `/settings?gdocs=connected&workspace=${encodeURIComponent(parsed.workspaceId)}`);
    } catch { res.status(502).json({ error: 'google_docs_oauth_callback_failed' }); }
  });
  app.delete('/api/settings/google-docs', async (req: Request, res: Response) => {
    const user = await requireAdmin(req, res, true);
    if (!user) return;
    const parsedWs = WorkspaceIdSchema.safeParse(req.query.workspace ?? (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>).workspaceId : undefined));
    if (!parsedWs.success) { res.status(400).json({ error: 'invalid_workspace' }); return; }
    if (!user.allowedWorkspaces.includes(parsedWs.data)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
    await store.deleteWorkspaceGoogleDocsAuth(parsedWs.data);
    res.json({ ok: true, workspaceId: parsedWs.data, envFallbackActive: Boolean((process.env[`GOOGLE_DOCS_REFRESH_TOKEN_${parsedWs.data.toUpperCase()}`] ?? '').trim()) });
  });
  app.post('/api/councils/:id/export/google-doc', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const mode = body.mode === undefined ? 'sync' : body.mode, readoutMode = body.readoutMode === undefined ? 'executive' : body.readoutMode;
    if (mode !== 'sync' && mode !== 'create_new') { res.status(400).json({ error: 'invalid_export_mode' }); return; }
    if (readoutMode !== 'executive' && readoutMode !== 'dossier') { res.status(400).json({ error: 'invalid_readout_mode' }); return; }
    const councilId = String(req.params.id);
    if (inFlightExports.has(councilId)) { res.status(409).json({ error: 'google_doc_export_in_progress' }); return; }
    inFlightExports.add(councilId);
    try {
      const council = await store.getCouncil(councilId);
      if (!council) { res.status(404).json({ error: 'not_found' }); return; }
      if (!user.allowedWorkspaces.includes(council.workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
      const config = await resolveWorkspaceGoogleDocsConfig(store, council.workspaceId, { encryptionSecrets, oauthFallback });
      if (!config || !config.clientId || !config.clientSecret) { res.status(503).json({ error: 'google_docs_not_connected', workspaceId: council.workspaceId }); return; }
      const project = council.projectId ? await store.getProject(council.projectId) : null;
      const readout = buildCouncilReadout(council, { mode: readoutMode, projectName: project && project.workspaceId === council.workspaceId ? project.name : null });
      const prevDocId = council.googleDoc?.docId ?? null, prevRevId = council.googleDoc?.lastRevisionId ?? null;
      const expectedEmail = await expectedWorkspaceEmail(council.workspaceId);
      if (expectedEmail && config.source === 'oauth' && config.accountEmail.trim().toLowerCase() !== expectedEmail) {
        res.status(403).json({ error: 'google_account_workspace_mismatch', workspaceId: council.workspaceId }); return;
      }
      const accessToken = await exchangeRefreshToken(config.refreshToken, { clientId: config.clientId, clientSecret: config.clientSecret, fetchImpl: fetchFn });
      if (expectedEmail) {
        const liveEmail = await fetchVerifiedGoogleEmail(accessToken, fetchFn);
        if (!liveEmail || liveEmail !== expectedEmail) {
          res.status(403).json({ error: 'google_account_workspace_mismatch', workspaceId: council.workspaceId }); return;
        }
      }
      const exported = await exportCouncilToGoogleDoc({ council, readout, accessToken, folderId: config.folderId, mode, fetchImpl: fetchFn });
      const locked = await mutateAuthorizedCouncilCas(user, council.id, 'council.google_doc_synced', (fresh) => {
        if ((fresh.googleDoc?.docId ?? null) !== prevDocId || (fresh.googleDoc?.lastRevisionId ?? null) !== prevRevId) throw new ProtocolError('CONCURRENT_MODIFICATION', 'Council Google Doc association changed concurrently during export.');
        fresh.googleDoc = exported.googleDoc;
        const prevMs = Date.parse(fresh.updatedAt); fresh.updatedAt = new Date(Number.isFinite(prevMs) ? Math.max(Date.now(), prevMs + 1) : Date.now()).toISOString();
        return exported.googleDoc;
      });
      if (!locked) { res.status(404).json({ error: 'not_found' }); return; }
      res.json({ ok: true, action: exported.action, council: locked.council, googleDoc: exported.googleDoc });
    } catch (err) {
      if (err instanceof GoogleDocRevisionConflictError) { res.status(409).json({ error: 'google_doc_revision_conflict', message: err.message, docId: err.docId, url: err.url, expectedRevisionId: err.expectedRevisionId, currentRevisionId: err.currentRevisionId, diffSummary: err.diffSummary }); return; }
      if (err instanceof ProtocolError) { res.status(err.code === 'FORBIDDEN_WORKSPACE' ? 403 : 409).json({ error: err.message }); return; }
      res.status(502).json({ error: 'google_docs_export_failed', message: err instanceof GoogleDocsApiError ? err.message : 'Google Docs export failed.' });
    } finally { inFlightExports.delete(councilId); }
  });
}
