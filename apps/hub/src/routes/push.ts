import { createECDH, createHash, randomUUID } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import { DataClassSchema, WorkspaceIdSchema } from '@councilit/shared';
import type { WarRoomUser } from '../auth.js';
import type { CouncilStore } from '../store.js';
import type { WebPushService } from '../web-push.js';

export interface PushAndVoiceRouteDeps {
  store: CouncilStore; webPush: WebPushService;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  openaiApiKey?: string; fetchImpl?: typeof fetch;
}

const AUDIO_EXT = new Map<string, string>([['audio/webm', 'webm'], ['audio/mp4', 'mp4'], ['audio/ogg', 'ogg'], ['audio/wav', 'wav']]);
const MAX_AUDIO_BYTES = 6 * 1024 * 1024, MAX_TRANSCRIPT_CHARS = 12_000, WHISPER_TIMEOUT_MS = 25_000, VOICE_WINDOW_MS = 60_000, MAX_VOICE_PER_MIN = 10, MAX_SUBS_PER_USER_WS = 10;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/, B64URL_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;

function resolvePushOwner(req: Request, user: WarRoomUser): string {
  if (user.authMethod === 'owner_key') {
    const raw = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    return `owner-key:${createHash('sha256').update(raw).digest('hex').slice(0, 16)}`;
  }
  return user.email;
}

function isValidP256Point(buf: Buffer): boolean {
  if (buf.length !== 65 || buf[0] !== 0x04) return false;
  try { const e = createECDH('prime256v1'); e.generateKeys(); e.computeSecret(buf); return true; } catch { return false; }
}

const runJsonParser = (parser: express.RequestHandler, req: Request, res: Response): Promise<boolean> =>
  new Promise((resolve) => parser(req, res, (err) => {
    if (!err) { resolve(true); return; }
    res.status(typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 400).json({ error: err instanceof Error ? err.message : 'Invalid audio payload.' });
    resolve(false);
  }));

export function mountPushAndVoiceRoutes(app: Express, deps: PushAndVoiceRouteDeps): void {
  const voiceJsonParser = express.json({ limit: '9mb' }), voiceHistory = new Map<string, number[]>();
  const claimVoiceQuota = (actorId: string): boolean => {
    const now = Date.now(), recent = (voiceHistory.get(actorId) ?? []).filter((t) => now - t < VOICE_WINDOW_MS);
    if (recent.length >= MAX_VOICE_PER_MIN) { voiceHistory.set(actorId, recent); return false; }
    if (voiceHistory.size >= 500 && !voiceHistory.has(actorId)) voiceHistory.delete(voiceHistory.keys().next().value!);
    recent.push(now); voiceHistory.set(actorId, recent); return true;
  };

  app.get('/api/push/config', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = await deps.requireWarRoomUser(req, res); if (!user) return;
    const ws = WorkspaceIdSchema.safeParse(req.query.workspaceId);
    let subscribedEndpoints: string[] | undefined;
    if (ws.success && user.allowedWorkspaces.includes(ws.data)) {
      const owner = resolvePushOwner(req, user);
      subscribedEndpoints = (await deps.store.listPushSubscriptionsForWorkspace(ws.data)).filter((s) => s.userEmail === owner).map((s) => s.endpoint);
    }
    res.json({ configured: deps.webPush.isConfigured(), vapidPublicKey: deps.webPush.getPublicKey(), ...(subscribedEndpoints ? { subscribedEndpoints } : {}) });
  });
  app.post('/api/push/subscriptions', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = await deps.requireWarRoomUser(req, res, true); if (!user) return;
    if (!deps.webPush.isConfigured()) { res.status(503).json({ configured: false, error: 'Web Push is not configured on this Hub.' }); return; }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>, ws = WorkspaceIdSchema.safeParse(body.workspaceId);
    if (!ws.success) { res.status(400).json({ error: 'invalid_workspace' }); return; }
    if (!user.allowedWorkspaces.includes(ws.data)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '', keys = body.keys && typeof body.keys === 'object' ? (body.keys as Record<string, unknown>) : null;
    const p256dh = typeof keys?.p256dh === 'string' ? keys.p256dh.trim() : '', authSecret = typeof keys?.auth === 'string' ? keys.auth.trim() : '';
    const p256dhBuf = B64URL_KEY_RE.test(p256dh) ? Buffer.from(p256dh, 'base64url') : Buffer.alloc(0), authBuf = B64URL_KEY_RE.test(authSecret) ? Buffer.from(authSecret, 'base64url') : Buffer.alloc(0);
    if (!isValidP256Point(p256dhBuf) || authBuf.length !== 16) { res.status(400).json({ error: 'Valid P-256 keys.p256dh (65 bytes) and keys.auth (16 bytes) are required.' }); return; }
    if (!(await deps.webPush.validateEndpoint(endpoint))) { res.status(400).json({ error: 'Push subscription endpoint must be a public https:// URL.' }); return; }
    const id = `push-${randomUUID()}`, subOwner = resolvePushOwner(req, user);
    const existingMine = (await deps.store.listPushSubscriptionsForWorkspace(ws.data)).filter((s) => s.userEmail === subOwner);
    if (!existingMine.some((s) => s.endpoint === endpoint) && existingMine.length >= MAX_SUBS_PER_USER_WS) { res.status(429).json({ error: 'Maximum push subscriptions reached for this workspace.' }); return; }
    if (!(await deps.store.savePushSubscription({ id, userEmail: subOwner, workspaceId: ws.data, endpoint, p256dh, authSecret, createdAt: new Date().toISOString() }))) { res.status(409).json({ error: 'Push endpoint is already registered to another user.' }); return; }
    res.status(201).json({ ok: true, id, workspaceId: ws.data, configured: true });
  });
  app.delete('/api/push/subscriptions', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = await deps.requireWarRoomUser(req, res, true); if (!user) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : typeof req.query.endpoint === 'string' ? req.query.endpoint.trim() : '';
    if (!endpoint || endpoint.length > 2048) { res.status(400).json({ error: 'endpoint is required.' }); return; }
    const subOwner = resolvePushOwner(req, user);
    res.json({ ok: true, deleted: await deps.store.deletePushSubscription(endpoint, subOwner) });
  });
  app.post('/api/attachments/transcribe-audio', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = await deps.requireWarRoomUser(req, res, true); if (!user) return;
    if (!user.isAdmin && user.finalizeWorkspaces.length === 0) { res.status(403).json({ error: 'Voice transcription requires admin or authorized workspace finalize access.' }); return; }
    if (!user.isAdmin && (await deps.store.getUserQuota(user.email))) { res.status(403).json({ error: 'Voice transcription is unavailable on starter beta quotas.' }); return; }
    if (!(await runJsonParser(voiceJsonParser, req, res))) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const parsedClass = DataClassSchema.safeParse(body.dataClass === undefined || body.dataClass === null || body.dataClass === '' ? 'personal_nonsensitive' : body.dataClass);
    if (!parsedClass.success) { res.status(400).json({ error: 'Invalid dataClass value.' }); return; }
    if (parsedClass.data === 'confidential') { res.status(400).json({ error: 'Cloud voice transcription is disabled for confidential councils.' }); return; }
    const mimeType = typeof body.mimeType === 'string' ? body.mimeType.split(';')[0].trim().toLowerCase() : '', ext = AUDIO_EXT.get(mimeType);
    if (!ext) { res.status(400).json({ error: 'Unsupported audio mimeType; use audio/webm, audio/mp4, audio/ogg, or audio/wav.' }); return; }
    const rawB64 = typeof body.contentBase64 === 'string' ? body.contentBase64.replace(/\s+/g, '') : '';
    if (!rawB64 || rawB64.length % 4 !== 0 || !BASE64_RE.test(rawB64)) { res.status(400).json({ error: 'Valid contentBase64 is required.' }); return; }
    const bytes = Buffer.from(rawB64, 'base64');
    if (bytes.length === 0) { res.status(400).json({ error: 'Audio recording cannot be empty.' }); return; }
    if (bytes.length > MAX_AUDIO_BYTES) { res.status(413).json({ error: 'Audio recording exceeds the 6 MB limit.' }); return; }
    const apiKey = deps.openaiApiKey?.trim();
    if (!apiKey) { res.status(503).json({ error: 'Voice transcription is unavailable (OPENAI_API_KEY not configured).' }); return; }
    if (!claimVoiceQuota(user.actorId)) { res.status(429).json({ error: 'Voice transcription rate limit reached (10/min); retry shortly.' }); return; }
    try {
      const form = new FormData(); form.append('file', new Blob([bytes], { type: mimeType }), `voice.${ext}`); form.append('model', 'whisper-1');
      const upstream = await (deps.fetchImpl ?? fetch)('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(WHISPER_TIMEOUT_MS) });
      if (!upstream.ok) { res.status(502).json({ error: `Audio transcription failed (HTTP ${upstream.status}).` }); return; }
      const json = (await upstream.json()) as { text?: unknown };
      res.json({ transcript: typeof json?.text === 'string' ? json.text.replace(/\u0000/g, '').trim().slice(0, MAX_TRANSCRIPT_CHARS) : '' });
    } catch { res.status(502).json({ error: 'Audio transcription request failed.' }); }
  });
}
