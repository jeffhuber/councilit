import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { WorkspaceIdSchema, type WorkspaceId } from '@councilit/shared';
import { hashToken, type HubAuthService, type WarRoomUser } from '../auth.js';
import type { CouncilStore } from '../store.js';

const PAIR_TTL_MS = 5 * 60 * 1000, PAIR_MAX_PER_IP = 5, PAIR_MAX_GLOBAL = 20, PAIR_MAX_TRACKED_IPS = 1000;

export interface RunnerRouteDeps {
  auth: HubAuthService;
  store: CouncilStore;
  publicBaseUrl: string;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  onRunnerTokenRevoked?: (tokenId: string) => void;
}

export function mountRunnerRoutes(app: Express, { auth, store, publicBaseUrl, requireWarRoomUser, onRunnerTokenRevoked }: RunnerRouteDeps): void {
  const cleanBaseUrl = publicBaseUrl.replace(/\/+$/, '');
  const wsUrl = `${cleanBaseUrl.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')}/ws/runner`;
  const ipAttempts = new Map<string, number[]>();
  let globalAttempts: number[] = [];

  const allowPairAttempt = (clientIp: string): boolean => {
    const now = Date.now(), cutoff = now - PAIR_TTL_MS;
    globalAttempts = globalAttempts.filter((ts) => ts > cutoff);
    if (globalAttempts.length >= PAIR_MAX_GLOBAL) return false;
    if (ipAttempts.size >= PAIR_MAX_TRACKED_IPS) {
      for (const [ip, list] of ipAttempts.entries()) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (fresh.length === 0) ipAttempts.delete(ip); else ipAttempts.set(ip, fresh);
      }
      if (!ipAttempts.has(clientIp) && ipAttempts.size >= PAIR_MAX_TRACKED_IPS) return false;
    }
    const recent = (ipAttempts.get(clientIp) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= PAIR_MAX_PER_IP) { ipAttempts.set(clientIp, recent); return false; }
    recent.push(now);
    ipAttempts.set(clientIp, recent);
    globalAttempts.push(now);
    return true;
  };

  const requireAdminUser = async (req: Request, res: Response, isMutation = false): Promise<WarRoomUser | null> => {
    const user = await requireWarRoomUser(req, res, isMutation);
    if (!user) return null;
    if (!(await auth.isHubAdminUser(user))) { res.status(403).json({ error: 'admin_required' }); return null; }
    return user;
  };

  const parseOptWs = (user: WarRoomUser, raw: unknown, res: Response): WorkspaceId | null | undefined => {
    if (raw === undefined || raw === '') return undefined;
    const parsed = WorkspaceIdSchema.safeParse(raw);
    if (!parsed.success) { res.status(400).json({ error: 'invalid_workspace' }); return null; }
    if (!user.allowedWorkspaces.includes(parsed.data)) { res.status(403).json({ error: 'forbidden_workspace' }); return null; }
    return parsed.data;
  };

  app.post('/api/runner/pair-code', async (req: Request, res: Response) => {
    const user = await requireAdminUser(req, res, true);
    if (!user) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const ws = parseOptWs(user, body.workspaceId === undefined || body.workspaceId === '' ? 'personal' : body.workspaceId, res);
    if (!ws) return;
    const now = Date.now(), expiresAt = new Date(now + PAIR_TTL_MS).toISOString(), createdAt = new Date(now).toISOString();
    let code = '';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = String(randomInt(100_000, 1_000_000));
      if (await store.saveRunnerPairingCode({ codeHash: hashToken(candidate), workspaceId: ws, createdBy: user.actorId, expiresAt, createdAt })) { code = candidate; break; }
    }
    if (!code) { res.status(503).json({ error: 'code_generation_failed' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ code, workspaceId: ws, expiresAt, command: `councilit-runner pair ${code} --hub ${cleanBaseUrl}` });
  });

  app.post('/api/runner/pair', async (req: Request, res: Response) => {
    if (!allowPairAttempt(req.ip || req.socket.remoteAddress || 'unknown')) { res.status(429).json({ error: 'rate_limited' }); return; }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!/^\d{6}$/.test(code)) { res.status(400).json({ error: 'invalid_code' }); return; }
    if (body.label !== undefined && typeof body.label !== 'string') { res.status(400).json({ error: 'invalid_label' }); return; }
    const label = (typeof body.label === 'string' ? body.label.trim().slice(0, 80) : '') || 'Local Runner';
    const consumed = await store.consumeRunnerPairingCode(hashToken(code));
    if (!consumed) { res.status(401).json({ error: 'invalid_or_expired_code' }); return; }
    const rawToken = `ci_runner_${randomBytes(24).toString('base64url')}`;
    const record = {
      id: `rtok_${randomUUID().slice(0, 8)}`, tokenHash: hashToken(rawToken), workspaceId: consumed.workspaceId,
      label, createdBy: consumed.createdBy, revokedAt: null, lastSeenAt: null, createdAt: new Date().toISOString(),
    };
    await store.saveRunnerToken(record);
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ runnerToken: rawToken, tokenId: record.id, workspaceId: record.workspaceId, wsUrl, label: record.label });
  });

  app.get('/api/runner/tokens', async (req: Request, res: Response) => {
    const user = await requireAdminUser(req, res);
    if (!user) return;
    const ws = parseOptWs(user, req.query.workspace, res);
    if (ws === null) return;
    const tokens = (await store.listRunnerTokens(ws)).filter((t) => user.allowedWorkspaces.includes(t.workspaceId));
    res.json({ tokens: tokens.map(({ id, workspaceId, label, createdBy, lastSeenAt, createdAt }) => ({ id, workspaceId, label, createdBy, lastSeenAt, createdAt })) });
  });

  app.delete('/api/runner/tokens/:id', async (req: Request, res: Response) => {
    const user = await requireAdminUser(req, res, true);
    if (!user) return;
    const id = String(req.params.id ?? '').trim();
    if (!id) { res.status(400).json({ error: 'invalid_token_id' }); return; }
    const ws = parseOptWs(user, req.query.workspace, res);
    if (ws === null) return;
    const existing = (await store.listRunnerTokens(ws)).find((t) => t.id === id);
    if (!existing) { res.status(404).json({ error: 'not_found' }); return; }
    if (!user.allowedWorkspaces.includes(existing.workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
    if (!(await store.revokeRunnerToken(id, existing.workspaceId))) { res.status(404).json({ error: 'not_found' }); return; }
    onRunnerTokenRevoked?.(id);
    res.json({ ok: true, id });
  });
}
