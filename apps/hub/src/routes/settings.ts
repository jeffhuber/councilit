import type { Express, Request, Response } from 'express';
import { MODEL_CATALOG, resolveValidModelIdForVendor, WorkspaceIdSchema, type ModelVendor, type WorkspaceId } from '@councilit/shared';
import type { HubAuthService, WarRoomUser } from '../auth.js';
import type { HostedCloudSeatRunner } from '../cloud-seats.js';
import { HUB_VERSION, MCP_TOOL_CATALOG_VERSION } from '../mcp.js';
import type { CouncilStore } from '../store.js';
import type { RunnerBroker } from '../wakes.js';

export interface SettingsRouteDeps {
  auth: HubAuthService;
  store: CouncilStore;
  cloudSeats: HostedCloudSeatRunner;
  runnerBroker: RunnerBroker;
  masterSecretConfigured: boolean;
  emailIntakeStatus?: { enabled: boolean; aliases: string[] };
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  resolveAllowedWorkspace: (user: WarRoomUser, rawWs: unknown, res: Response) => WorkspaceId | null | undefined;
  listPairedTokens?: (workspaceId: WorkspaceId) => Promise<Array<{ id: string; workspaceId: WorkspaceId; label: string; createdBy: string; lastSeenAt: string | null; createdAt: string }>>;
  getGoogleDocsStatus?: (workspaceId: WorkspaceId) => Promise<{ connected: boolean; accountEmail: string; source: 'oauth' | 'env' | null }>;
  smokeCooldownMs?: number;
}

function validateOptionalVendorModel(raw: unknown, vendor: ModelVendor): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: `${vendor} model must be a string or null` };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const resolved = resolveValidModelIdForVendor(trimmed, vendor);
  if (!resolved) {
    return { ok: false, error: `Unknown or non-${vendor} model '${trimmed}'` };
  }
  return { ok: true, value: resolved };
}

function normalizeSemver(version: string | null | undefined): string | null {
  if (typeof version !== 'string') return null;
  const cleaned = version.trim().replace(/^v/i, '').trim();
  return cleaned || null;
}

export function hasRunnerVersionDrift(hubVersion: string, runnerVersion: string | null | undefined): boolean {
  const hub = normalizeSemver(hubVersion);
  const runner = normalizeSemver(runnerVersion);
  return Boolean(hub && runner && hub !== runner);
}

function resolveMcpEndpointUrl(auth: HubAuthService, req: Request): string {
  const warRoomBase = auth.getWarRoomBaseUrl?.() ?? '';
  const rawEnvBase = process.env.PUBLIC_BASE_URL?.trim();
  if (rawEnvBase) {
    try {
      const envUrl = new URL(rawEnvBase);
      if (envUrl.protocol === 'http:' || envUrl.protocol === 'https:') {
        if (!warRoomBase) return `${envUrl.origin}/mcp`;
        const warRoomUrl = new URL(warRoomBase);
        const envHost = envUrl.hostname.toLowerCase();
        const warRoomHost = warRoomUrl.hostname.toLowerCase();
        const exactOrigin = envUrl.origin.toLowerCase() === warRoomUrl.origin.toLowerCase();
        const mcpSubdomain =
          envUrl.protocol === 'https:' &&
          warRoomUrl.protocol === 'https:' &&
          envHost === `mcp.${warRoomHost}` &&
          envUrl.port === warRoomUrl.port;
        if (exactOrigin || mcpSubdomain) return `${envUrl.origin}/mcp`;
      }
    } catch { /* fallback below */ }
  }
  const validatedOrigin = (auth.getRequestOrigin?.(req) || warRoomBase || 'http://localhost:8787').replace(/\/+$/, '');
  return `${validatedOrigin}/mcp`;
}

export function mountSettingsRoutes(app: Express, deps: SettingsRouteDeps): void {
  const { auth, store, cloudSeats, runnerBroker, masterSecretConfigured, requireWarRoomUser, resolveAllowedWorkspace } = deps;
  const smokeCooldownMs = deps.smokeCooldownMs ?? 10_000;
  const lastSmokeByWorkspace = new Map<string, number>();

  app.get('/api/settings', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res);
    if (!user) return;
    const requestedWs = req.query.workspace === undefined || req.query.workspace === '' ? (user.allowedWorkspaces[0] ?? 'personal') : req.query.workspace;
    const ws = resolveAllowedWorkspace(user, requestedWs, res);
    if (!ws) return;

    const canManage = await auth.isHubAdminUser(user);
    const [saved, effectiveModels, schemaVersion, pairedTokens, googleDocs] = await Promise.all([
      store.getWorkspaceSettings(ws),
      cloudSeats.getEffectiveModels(ws),
      store.getSchemaVersion().catch(() => 'unknown'),
      canManage && deps.listPairedTokens ? deps.listPairedTokens(ws).catch(() => []) : Promise.resolve([]),
      deps.getGoogleDocsStatus ? deps.getGoogleDocsStatus(ws).catch(() => ({ connected: false, accountEmail: '', source: null })) : Promise.resolve({ connected: false, accountEmail: '', source: null }),
    ]);
    const runner = runnerBroker.getStatus?.(ws) ?? { online: runnerBroker.isOnline(ws), version: null, hostname: null, connectedAt: null, capabilities: null };
    res.json({
      workspaceId: ws,
      canManage,
      hostedProviders: cloudSeats.getConfiguredProviders(),
      hostedProviderSources: cloudSeats.getProviderSources(),
      xaiConfigured: cloudSeats.isVendorConfigured?.('xai') ?? false,
      xaiAutoEnabled: cloudSeats.hasDirectXaiKey?.() ?? false,
      xaiModel: cloudSeats.getXaiModel?.() ?? 'grok-4',
      defaultModels: cloudSeats.getDefaultModels(),
      workspaceModels: {
        anthropicModel: saved?.anthropicModel ?? null,
        openaiModel: saved?.openaiModel ?? null,
        geminiModel: saved?.geminiModel ?? null,
      },
      shareGlobalLeaderboard: Boolean(saved?.shareGlobalLeaderboard),
      effectiveModels,
      modelCatalog: MODEL_CATALOG,
      runner,
      ...(canManage ? { pairedTokens } : {}),
      integrations: {
        googleDocs: canManage ? googleDocs : { ...googleDocs, accountEmail: '' },
        emailIntake: deps.emailIntakeStatus ?? { enabled: false, aliases: [] },
      },
      authStatus: {
        googleSignInEnabled: auth.isGoogleSignInEnabled(),
        masterSecretConfigured,
        schemaVersion,
      },
      hubDiagnostics: {
        hubVersion: HUB_VERSION,
        mcpCatalogVersion: MCP_TOOL_CATALOG_VERSION,
        mcpEndpointUrl: resolveMcpEndpointUrl(auth, req),
        runnerVersionDrift: Boolean(runner.online && hasRunnerVersionDrift(HUB_VERSION, runner.version)),
      },
    });
  });

  app.put('/api/settings/models', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    if (!(await auth.isHubAdminUser(user))) { res.status(403).json({ error: 'admin_required' }); return; }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const parsedWs = WorkspaceIdSchema.safeParse(body.workspaceId);
    if (!parsedWs.success) { res.status(400).json({ error: 'invalid_workspace' }); return; }
    const ws = parsedWs.data;
    if (!user.allowedWorkspaces.includes(ws)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }

    const existing = await store.getWorkspaceSettings(ws);
    const anthropic = body.anthropicModel === undefined
      ? { ok: true as const, value: existing?.anthropicModel ?? null }
      : validateOptionalVendorModel(body.anthropicModel, 'anthropic');
    if (!anthropic.ok) { res.status(400).json({ error: anthropic.error }); return; }
    const openai = body.openaiModel === undefined
      ? { ok: true as const, value: existing?.openaiModel ?? null }
      : validateOptionalVendorModel(body.openaiModel, 'openai');
    if (!openai.ok) { res.status(400).json({ error: openai.error }); return; }
    const google = body.geminiModel === undefined
      ? { ok: true as const, value: existing?.geminiModel ?? null }
      : validateOptionalVendorModel(body.geminiModel, 'google');
    if (!google.ok) { res.status(400).json({ error: google.error }); return; }
    const now = new Date().toISOString();
    await store.upsertWorkspaceSettings({
      workspaceId: ws,
      anthropicModel: anthropic.value,
      openaiModel: openai.value,
      geminiModel: google.value,
      updatedBy: user.email || user.actorId,
      updatedAt: now,
    });
    const effectiveModels = await cloudSeats.getEffectiveModels(ws);
    res.json({
      workspaceId: ws,
      workspaceModels: { anthropicModel: anthropic.value, openaiModel: openai.value, geminiModel: google.value },
      effectiveModels,
    });
  });

  app.put('/api/settings/analytics', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    if (!(await auth.isHubAdminUser(user))) { res.status(403).json({ error: 'admin_required' }); return; }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const parsedWs = WorkspaceIdSchema.safeParse(body.workspaceId);
    if (!parsedWs.success) { res.status(400).json({ error: 'invalid_workspace' }); return; }
    const ws = parsedWs.data;
    if (!user.allowedWorkspaces.includes(ws)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
    if (typeof body.shareGlobalLeaderboard !== 'boolean') {
      res.status(400).json({ error: 'shareGlobalLeaderboard must be a boolean' });
      return;
    }
    await store.setWorkspaceGlobalLeaderboard(ws, body.shareGlobalLeaderboard, user.email || user.actorId, new Date().toISOString());
    res.json({ workspaceId: ws, shareGlobalLeaderboard: body.shareGlobalLeaderboard });
  });

  app.post('/api/settings/smoke-providers', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    if (!(await auth.isHubAdminUser(user))) { res.status(403).json({ error: 'admin_required' }); return; }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const parsedWs = WorkspaceIdSchema.safeParse(body.workspaceId ?? 'personal');
    if (!parsedWs.success) { res.status(400).json({ error: 'invalid_workspace' }); return; }
    const ws = parsedWs.data;
    if (!user.allowedWorkspaces.includes(ws)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }

    const nowMs = Date.now();
    const lastMs = lastSmokeByWorkspace.get(ws) ?? 0;
    if (smokeCooldownMs > 0 && nowMs - lastMs < smokeCooldownMs) {
      res.status(429).json({ error: 'rate_limited', retryAfterMs: smokeCooldownMs - (nowMs - lastMs) });
      return;
    }
    lastSmokeByWorkspace.set(ws, nowMs);
    const results = await cloudSeats.smokeProviders(ws, body.grounding === true);
    res.json({ workspaceId: ws, checkedAt: new Date().toISOString(), results });
  });
}
