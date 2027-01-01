import type { Express, Request, Response } from 'express';
import { formatWorkspaceLabel, ProtocolError, WorkspaceIdSchema, type WorkspaceId } from '@councilit/shared';
import { isCookieSessionAuth, type HubAuthService, type WarRoomUser } from '../auth.js';
import type { CouncilStore } from '../store.js';

export interface AdminRouteDeps {
  auth: HubAuthService;
  store: CouncilStore;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  isRunnerOnline?: (workspaceId: WorkspaceId) => boolean;
  isWorkspaceConfiguredByIntegration?: (workspaceId: WorkspaceId) => boolean;
}

function hasWorkspaceEnvIntegration(id: WorkspaceId): boolean {
  const upper = id.toUpperCase();
  return [
    `DEVIN_WEBHOOK_URL_${upper}`,
    `DEVIN_WEBHOOK_SECRET_${upper}`,
    `GOOGLE_DOCS_REFRESH_TOKEN_${upper}`,
    `GOOGLE_DOCS_FOLDER_ID_${upper}`,
    `GOOGLE_DOCS_ACCOUNT_EMAIL_${upper}`,
    `COUNCIL_RUNNER_SECRET_${upper}`,
    `CLAUDE_CODE_OAUTH_TOKEN_${upper}`,
    `CODEX_HOME_${upper}`,
    `COUNCIL_CLI_HOME_${upper}`,
  ].some((k) => Boolean(process.env[k]?.trim()));
}

function isWorkspaceReferencedByGlobalEnv(id: WorkspaceId): boolean {
  const csvMatches = (raw?: string) =>
    (raw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).includes(id);
  return (
    process.env.SLACK_DEFAULT_WORKSPACE?.trim().toLowerCase() === id ||
    csvMatches(process.env.SLACK_ALLOWED_WORKSPACES) ||
    csvMatches(process.env.COUNCIL_DEFAULT_WORKSPACES)
  );
}

export function mountAdminRoutes(app: Express, { auth, store, requireWarRoomUser, isRunnerOnline, isWorkspaceConfiguredByIntegration }: AdminRouteDeps): void {
  // Hub-owner-only user workspace access management (fail-closed: never allow workspace-scoped users to read or mutate the global directory)
  const requireAdminUser = async (req: Request, res: Response, isMutation = false): Promise<WarRoomUser | null> => {
    const user = await requireWarRoomUser(req, res, isMutation);
    if (!user) return null;
    if (!(await auth.isHubAdminUser(user))) {
      res.status(403).json({ error: 'admin_required' });
      return null;
    }
    return user;
  };

  app.get('/api/admin/users', async (req: Request, res: Response) => {
    if (!(await requireAdminUser(req, res))) return;
    const merged = new Map<string, { email: string; displayName: string; allowedWorkspaces: WorkspaceId[]; finalizeWorkspaces: WorkspaceId[]; isAdmin: boolean; source: 'db' | 'env' }>();
    const envFinalize = auth.getEnvUserFinalizeWorkspaces();
    for (const [email, allowedWorkspaces] of Object.entries(auth.getEnvUserWorkspaces())) {
      const isAdmin = auth.isEnvSeededOwner(email);
      merged.set(email, {
        email,
        displayName: '',
        allowedWorkspaces,
        finalizeWorkspaces: isAdmin ? [...allowedWorkspaces] : (envFinalize[email] ?? []).filter((w) => allowedWorkspaces.includes(w)),
        isAdmin,
        source: 'env',
      });
    }
    const bootOwner = (await store.getBootstrapState())?.ownerEmail.trim().toLowerCase() ?? '';
    for (const row of await store.listUserAccess()) {
      const isOwner = auth.isEnvSeededOwner(row.email) || (Boolean(bootOwner) && row.email === bootOwner);
      const effectiveAdmin = row.allowedWorkspaces.length > 0 && isOwner && Boolean(row.isAdmin);
      const finalizeWorkspaces = effectiveAdmin
        ? [...row.allowedWorkspaces]
        : row.isAdmin
          ? []
          : (row.finalizeWorkspaces ?? []).filter((w) => row.allowedWorkspaces.includes(w));
      merged.set(row.email, { email: row.email, displayName: row.displayName, allowedWorkspaces: row.allowedWorkspaces, finalizeWorkspaces, isAdmin: effectiveAdmin, source: 'db' });
    }
    const workspaces = await auth.listKnownWorkspaces();
    res.json({ users: [...merged.values()].sort((a, b) => a.email.localeCompare(b.email)), workspaces });
  });

  app.post('/api/admin/workspaces', async (req: Request, res: Response) => {
    const admin = await requireAdminUser(req, res, true);
    if (!admin) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const parsed = WorkspaceIdSchema.safeParse(body.id);
    if (!parsed.success) { res.status(400).json({ error: 'invalid_workspace_id' }); return; }
    const id = parsed.data;
    const hasEnvScopedIntegration = hasWorkspaceEnvIntegration(id);
    const existingWs = await auth.listKnownWorkspaces();
    if (existingWs.includes(id) || (hasEnvScopedIntegration && !admin.allowedWorkspaces.includes(id))) {
      res.status(409).json({ error: 'workspace_already_exists' });
      return;
    }
    const displayName = typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim().slice(0, 80) : formatWorkspaceLabel(id);
    let created = false;
    try {
      created = await store.createWorkspaceIfAbsent(
        { id, displayName },
        isCookieSessionAuth(admin.authMethod)
          ? { email: admin.email, displayName: admin.name, fallbackWorkspaces: auth.getEnvUserWorkspaces()[admin.email.trim().toLowerCase()] ?? admin.allowedWorkspaces }
          : undefined,
      );
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'FORBIDDEN_WORKSPACE') { res.status(403).json({ error: 'admin_required' }); return; }
      throw err;
    }
    if (!created) { res.status(409).json({ error: 'workspace_already_exists' }); return; }
    if (isCookieSessionAuth(admin.authMethod) && admin.sessionId) {
      await auth.grantSessionWorkspace(admin.sessionId, id);
    }
    res.status(201).json({ workspace: { id, displayName } });
  });

  app.delete('/api/admin/workspaces/:id', async (req: Request, res: Response) => {
    const admin = await requireAdminUser(req, res, true);
    if (!admin) return;
    const parsed = WorkspaceIdSchema.safeParse(String(req.params.id ?? '').trim().toLowerCase());
    if (!parsed.success) { res.status(400).json({ error: 'invalid_workspace_id' }); return; }
    const id = parsed.data;
    if (id === 'personal') { res.status(400).json({ error: 'cannot_delete_default_workspace' }); return; }
    if (isCookieSessionAuth(admin.authMethod) && !admin.allowedWorkspaces.includes(id)) {
      res.status(403).json({ error: 'forbidden_workspace' });
      return;
    }
    const envUsesWorkspace = Object.values(auth.getEnvUserWorkspaces()).some((wsList) => wsList.includes(id));
    if (
      envUsesWorkspace ||
      hasWorkspaceEnvIntegration(id) ||
      isWorkspaceReferencedByGlobalEnv(id) ||
      isWorkspaceConfiguredByIntegration?.(id) ||
      isRunnerOnline?.(id)
    ) {
      res.status(409).json({ error: 'workspace_not_empty' });
      return;
    }
    const outcome = await store.deleteEmptyWorkspace(id);
    if (outcome === 'not_found') { res.status(404).json({ error: 'not_found' }); return; }
    if (outcome === 'not_empty') { res.status(409).json({ error: 'workspace_not_empty' }); return; }
    res.json({ ok: true, id });
  });

  app.post('/api/admin/users', async (req: Request, res: Response) => {
    const admin = await requireAdminUser(req, res, true);
    if (!admin) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { res.status(400).json({ error: 'invalid_email' }); return; }
    if (body.displayName !== undefined && typeof body.displayName !== 'string') { res.status(400).json({ error: 'invalid_display_name' }); return; }
    if (!Array.isArray(body.allowedWorkspaces) || body.allowedWorkspaces.length === 0) { res.status(400).json({ error: 'allowedWorkspaces must be a non-empty array' }); return; }
    const allowedWorkspaces: WorkspaceId[] = [];
    for (const raw of body.allowedWorkspaces) {
      const parsed = WorkspaceIdSchema.safeParse(raw);
      if (!parsed.success) { res.status(400).json({ error: `invalid_workspace: ${String(raw)}` }); return; }
      if (!allowedWorkspaces.includes(parsed.data)) allowedWorkspaces.push(parsed.data);
    }
    if (body.isAdmin !== undefined && typeof body.isAdmin !== 'boolean') { res.status(400).json({ error: 'isAdmin must be a boolean' }); return; }
    const isAdmin = body.isAdmin === true;
    if (isAdmin && !(await auth.isHubOwnerEmail(email))) { res.status(400).json({ error: 'admin_grant_owner_only' }); return; }
    let finalizeWorkspaces: WorkspaceId[] = [];
    if (body.finalizeWorkspaces !== undefined) {
      if (!Array.isArray(body.finalizeWorkspaces)) { res.status(400).json({ error: 'finalizeWorkspaces must be an array' }); return; }
      for (const raw of body.finalizeWorkspaces) {
        const parsed = WorkspaceIdSchema.safeParse(raw);
        if (!parsed.success) { res.status(400).json({ error: `invalid_workspace: ${String(raw)}` }); return; }
        if (!allowedWorkspaces.includes(parsed.data)) { res.status(400).json({ error: 'finalizeWorkspaces must be a subset of allowedWorkspaces' }); return; }
        if (!finalizeWorkspaces.includes(parsed.data)) finalizeWorkspaces.push(parsed.data);
      }
    }
    // Admins derive finalize rights dynamically from verified owner+admin status; never persist implicit admin grants in finalize_workspaces.
    const storedFinalizeWorkspaces = isAdmin ? [] : finalizeWorkspaces;
    const effectiveFinalizeWorkspaces = isAdmin ? [...allowedWorkspaces] : finalizeWorkspaces;
    const isSelf = isCookieSessionAuth(admin.authMethod) && email === admin.email.trim().toLowerCase();
    if (isSelf && !isAdmin) { res.status(400).json({ error: 'cannot_demote_self' }); return; }
    if (allowedWorkspaces.some((w) => !admin.allowedWorkspaces.includes(w))) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
    if (isSelf && admin.allowedWorkspaces.some((w) => !allowedWorkspaces.includes(w))) { res.status(400).json({ error: 'cannot_narrow_self' }); return; }
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 120) : '';
    const now = new Date().toISOString();
    const actorAllowedWorkspaces = isCookieSessionAuth(admin.authMethod) ? admin.allowedWorkspaces : undefined;
    const envFallbackWorkspaces = auth.getEnvUserWorkspaces()[email];
    const envFallbackFinalizeWorkspaces = auth.getEnvUserFinalizeWorkspaces()[email];
    try {
      await store.ensureWorkspaces(allowedWorkspaces);
      const revokedSessions = await store.upsertUserAccess(
        { email, displayName, allowedWorkspaces, finalizeWorkspaces: storedFinalizeWorkspaces, isAdmin, createdAt: now, updatedAt: now },
        { actorAllowedWorkspaces, envFallbackWorkspaces, envFallbackFinalizeWorkspaces, envFallbackIsAdmin: auth.isEnvSeededOwner(email) },
      );
      auth.notifySessionsRevoked(revokedSessions);
      res.json({ user: { email, displayName, allowedWorkspaces, finalizeWorkspaces: effectiveFinalizeWorkspaces, isAdmin, source: 'db' as const }, revokedSessions: revokedSessions.length });
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'FORBIDDEN_WORKSPACE') { res.status(403).json({ error: 'forbidden_workspace' }); return; }
      throw err;
    }
  });

  app.delete('/api/admin/users/:email', async (req: Request, res: Response) => {
    const admin = await requireAdminUser(req, res, true);
    if (!admin) return;
    const email = String(req.params.email ?? '').trim().toLowerCase();
    if (!email) { res.status(400).json({ error: 'invalid_email' }); return; }
    if (email === admin.email.trim().toLowerCase()) { res.status(400).json({ error: 'cannot_revoke_self' }); return; }
    const actorAllowedWorkspaces = isCookieSessionAuth(admin.authMethod) ? admin.allowedWorkspaces : undefined;
    const envFallbackWorkspaces = auth.getEnvUserWorkspaces()[email];
    const envFallbackFinalizeWorkspaces = auth.getEnvUserFinalizeWorkspaces()[email];
    try {
      let revokedSessions: string[] = [];
      const existing = await store.getUserAccess(email);
      if (auth.isEnvSeededUser(email)) {
        const now = new Date().toISOString();
        revokedSessions = await store.upsertUserAccess(
          { email, displayName: existing?.displayName ?? '', allowedWorkspaces: [], finalizeWorkspaces: [], isAdmin: false, createdAt: existing?.createdAt ?? now, updatedAt: now },
          { revokeSessions: true, actorAllowedWorkspaces, envFallbackWorkspaces, envFallbackFinalizeWorkspaces, envFallbackIsAdmin: auth.isEnvSeededOwner(email) },
        );
      } else {
        if (!existing || existing.allowedWorkspaces.length === 0) { res.status(404).json({ error: 'not_found' }); return; }
        const targetQuota = await store.getUserQuota(email);
        const effectiveActorAllowed = actorAllowedWorkspaces && targetQuota?.workspaceId
          ? [...actorAllowedWorkspaces, targetQuota.workspaceId]
          : actorAllowedWorkspaces;
        const now = new Date().toISOString();
        revokedSessions = await store.upsertUserAccess(
          { email, displayName: existing.displayName, allowedWorkspaces: [], finalizeWorkspaces: [], isAdmin: false, createdAt: existing.createdAt, updatedAt: now },
          { revokeSessions: true, actorAllowedWorkspaces: effectiveActorAllowed },
        );
      }
      auth.notifySessionsRevoked(revokedSessions);
      res.json({ ok: true, email, revokedSessions: revokedSessions.length });
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'FORBIDDEN_WORKSPACE') { res.status(403).json({ error: 'forbidden_workspace' }); return; }
      throw err;
    }
  });
}
