import { timingSafeEqual } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { WorkspaceIdSchema, type WorkspaceId } from '@councilit/shared';
import { hashToken } from './auth.js';
import type { CouncilStore } from './store.js';
import type { RunnerBroker, RunnerCapabilities, RunnerJobPayload, RunnerStatus } from './wakes.js';

export interface RunnerWsHubOptions {
  store: CouncilStore;
  getRunnerSecrets: (workspaceId: WorkspaceId) => string[];
}

export interface RunnerWsHub {
  broker: RunnerBroker;
  offlineStatus: (workspaceId?: string) => RunnerStatus;
  onRunnerTokenRevoked: (tokenId: string) => void;
  attachServer: (
    server: Server,
    onWorkspaceReconnected: (workspaceId: WorkspaceId) => Promise<void>,
  ) => { close: () => Promise<void> };
}

export function createRunnerWsHub({ store, getRunnerSecrets }: RunnerWsHubOptions): RunnerWsHub {
  const runnerSockets = new Map<string, WebSocket>();
  const runnerMeta = new Map<string, Omit<RunnerStatus, 'online'>>();
  const runnerLastSeen = new Map<string, string>();
  const recordLastSeen = (wsKey: string): string => {
    const now = new Date().toISOString();
    if (!runnerLastSeen.has(wsKey) && runnerLastSeen.size >= 500) {
      runnerLastSeen.delete(runnerLastSeen.keys().next().value!);
    }
    runnerLastSeen.set(wsKey, now);
    return now;
  };
  const offlineStatus = (workspaceId?: string): RunnerStatus => ({
    online: false,
    version: null,
    hostname: null,
    connectedAt: null,
    lastSeenAt: workspaceId ? (runnerLastSeen.get(workspaceId.trim().toLowerCase()) ?? null) : null,
    capabilities: null,
  });
  const runnerSocketTokenId = new WeakMap<WebSocket, string>();
  const runnerSocketTokenHash = new WeakMap<WebSocket, string>();
  const revokedRunnerTokenIds = new Set<string>();

  const onRunnerTokenRevoked = (tokenId: string) => {
    if (revokedRunnerTokenIds.size >= 500) revokedRunnerTokenIds.delete(revokedRunnerTokenIds.values().next().value!);
    revokedRunnerTokenIds.add(tokenId);
    for (const [wsKey, sock] of runnerSockets.entries()) {
      if (runnerSocketTokenId.get(sock) === tokenId) {
        runnerSockets.delete(wsKey);
        runnerMeta.delete(wsKey);
        sock.close(1008, 'Runner token revoked');
      }
    }
  };

  const broker: RunnerBroker = {
    isOnline: (workspaceId?: string) => {
      if (workspaceId) {
        const sock = runnerSockets.get(workspaceId.trim().toLowerCase());
        return Boolean(sock && sock.readyState === 1);
      }
      return Array.from(runnerSockets.values()).some((s) => s.readyState === 1);
    },
    dispatch: (job: RunnerJobPayload) => {
      const sock = runnerSockets.get(job.workspaceId.trim().toLowerCase());
      if (!sock || sock.readyState !== 1) return false;
      sock.send(JSON.stringify({ type: 'dispatch_job', job }));
      return true;
    },
    getStatus: (workspaceId?: string) => {
      const wsKey = workspaceId
        ? workspaceId.trim().toLowerCase()
        : Array.from(runnerSockets.entries()).find(([, s]) => s.readyState === 1)?.[0];
      const sock = wsKey ? runnerSockets.get(wsKey) : undefined;
      if (!wsKey || !sock || sock.readyState !== 1) return offlineStatus(workspaceId);
      const meta = runnerMeta.get(wsKey);
      return {
        online: true,
        version: meta?.version ?? null,
        hostname: meta?.hostname ?? null,
        connectedAt: meta?.connectedAt ?? null,
        lastSeenAt: runnerLastSeen.get(wsKey) ?? meta?.connectedAt ?? null,
        capabilities: meta?.capabilities ? { ...meta.capabilities, ollamaModels: [...meta.capabilities.ollamaModels] } : null,
      };
    },
  };

  const attachServer = (server: Server, onWorkspaceReconnected: (workspaceId: WorkspaceId) => Promise<void>) => {
    const wss = new WebSocketServer({ server, path: '/ws/runner', maxPayload: 64 * 1024 });
    const runnerAlive = new WeakMap<WebSocket, boolean>();

    wss.on('connection', async (ws, req) => {
      const rawWs = req.headers['x-runner-workspace'];
      const parsedWs = WorkspaceIdSchema.safeParse(typeof rawWs === 'string' && rawWs.trim() ? rawWs.trim().toLowerCase() : 'personal');
      const workspaceId = parsedWs.success ? parsedWs.data : null;
      ws.on('error', () => {
        if (workspaceId && runnerSockets.get(workspaceId) === ws) {
          runnerSockets.delete(workspaceId);
          runnerMeta.delete(workspaceId);
        }
        ws.terminate();
      });
      if (!workspaceId) {
        ws.close(1008, 'Invalid runner workspace');
        return;
      }
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const authBuf = Buffer.from(authHeader, 'utf8');
      let authMatch = getRunnerSecrets(workspaceId).some((candidateSecret) => {
        const expectedBuf = Buffer.from(`Bearer ${candidateSecret}`, 'utf8');
        return expectedBuf.length > 0 && authBuf.length === expectedBuf.length && timingSafeEqual(authBuf, expectedBuf);
      });
      let pairedTokenId: string | null = null;
      let pairedTokenHash: string | null = null;
      if (!authMatch && authHeader.startsWith('Bearer ci_runner_')) {
        try {
          const candidateHash = hashToken(authHeader.slice('Bearer '.length).trim());
          const tok = await store.findRunnerTokenByHash(candidateHash);
          if (tok && tok.workspaceId === workspaceId && !revokedRunnerTokenIds.has(tok.id)) {
            authMatch = true;
            pairedTokenId = tok.id;
            pairedTokenHash = candidateHash;
          }
        } catch {
          if (ws.readyState === 1) ws.close(1011, 'Runner auth error');
          return;
        }
      }
      if (ws.readyState !== 1) return;
      if (!authMatch || (pairedTokenId && revokedRunnerTokenIds.has(pairedTokenId))) {
        ws.close(1008, 'Unauthorized runner secret');
        return;
      }
      if (req.headers['x-runner-probe'] === '1') {
        ws.close(1000, 'Runner auth verified');
        return;
      }
      const prevSock = runnerSockets.get(workspaceId);
      if (prevSock && prevSock !== ws && prevSock.readyState === 1) {
        // Keep the existing live runner uninterrupted; ping it to detect stale half-open sockets and reject the duplicate.
        prevSock.ping();
        ws.close(4001, 'Runner already connected for workspace');
        return;
      }
      runnerAlive.set(ws, true);
      if (pairedTokenId && pairedTokenHash) {
        runnerSocketTokenId.set(ws, pairedTokenId);
        runnerSocketTokenHash.set(ws, pairedTokenHash);
        void store.touchRunnerTokenLastSeen(pairedTokenId).catch(() => undefined);
      }
      const connectedAt = recordLastSeen(workspaceId);
      ws.on('pong', () => {
        runnerAlive.set(ws, true);
        recordLastSeen(workspaceId);
      });
      runnerSockets.set(workspaceId, ws);
      runnerMeta.set(workspaceId, { version: null, hostname: null, connectedAt, capabilities: null });
      ws.on('message', (raw) => {
        const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
        if (buf.length > 16_384 || runnerSockets.get(workspaceId) !== ws) return;
        let rec: Record<string, unknown>;
        try {
          const parsed = JSON.parse(buf.toString('utf8')) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          rec = parsed as Record<string, unknown>;
        } catch { return; }
        if (rec.type !== 'runner_hello') return;
        recordLastSeen(workspaceId);
        const version = typeof rec.version === 'string' && rec.version.trim() ? rec.version.trim().slice(0, 40) : null;
        const hostname = typeof rec.hostname === 'string' && rec.hostname.trim() ? rec.hostname.trim().slice(0, 80) : null;
        const c = rec.capabilities && typeof rec.capabilities === 'object' && !Array.isArray(rec.capabilities) ? (rec.capabilities as Record<string, unknown>) : null;
        const capabilities: RunnerCapabilities | null = c
          ? {
              claude: Boolean(c.claude), agy: Boolean(c.agy), codex: Boolean(c.codex), ollama: Boolean(c.ollama),
              ollamaModels: Array.isArray(c.ollamaModels)
                ? c.ollamaModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0).slice(0, 30).map((m) => m.trim().slice(0, 120))
                : [],
            }
          : null;
        runnerMeta.set(workspaceId, { version, hostname, connectedAt: runnerMeta.get(workspaceId)?.connectedAt ?? new Date().toISOString(), capabilities });
      });
      void onWorkspaceReconnected(workspaceId).catch(() => undefined);
      ws.on('close', () => {
        if (runnerSockets.get(workspaceId) === ws) {
          runnerSockets.delete(workspaceId);
          runnerMeta.delete(workspaceId);
        }
      });
    });

    const runnerHeartbeatTimer = setInterval(() => {
      for (const [workspaceId, sock] of runnerSockets.entries()) {
        if (sock.readyState !== 1) {
          runnerSockets.delete(workspaceId);
          runnerMeta.delete(workspaceId);
          continue;
        }
        if (runnerAlive.get(sock) === false) {
          runnerSockets.delete(workspaceId);
          runnerMeta.delete(workspaceId);
          sock.terminate();
          continue;
        }
        runnerAlive.set(sock, false);
        sock.ping();
        const tokHash = runnerSocketTokenHash.get(sock);
        if (tokHash) {
          void store.findRunnerTokenByHash(tokHash).then((tok) => {
            if (!tok && runnerSockets.get(workspaceId) === sock) {
              runnerSockets.delete(workspaceId);
              runnerMeta.delete(workspaceId);
              sock.close(1008, 'Runner token revoked');
            }
          }).catch(() => undefined);
        }
      }
    }, 30_000);
    runnerHeartbeatTimer.unref();

    return {
      close: async () => {
        clearInterval(runnerHeartbeatTimer);
        await new Promise<void>((resolve) => wss.close(() => resolve()));
      },
    };
  };

  return { broker, offlineStatus, onRunnerTokenRevoked, attachServer };
}
