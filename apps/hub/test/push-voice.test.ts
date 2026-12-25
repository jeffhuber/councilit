import { createECDH, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';
import { parseVapidPrivateKey, validatePushEndpoint, WebPushService } from '../src/web-push.js';

function makeVapidKeys() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' }) as { x: string; y: string; d: string };
  const vapidPublicKey = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  return { vapidPublicKey, vapidPrivateKeyRaw: jwk.d, vapidPrivateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() };
}
function makeClientPushKeys() {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
}
const cookie = (id: string) => `ci_session=${id}.${createHmac('sha256', 'test-sec').update(id).digest('base64url')}`;

describe('Milestone 8A: Web Push Notifications & Voice-to-Council Intake', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('handles unconfigured VAPID, enforces workspace ACL + SSRF blocking, and supports push subscription CRUD', async () => {
    const keys = makeVapidKeys(), clientKeys = makeClientPushKeys();
    const uncfg = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', webPush: { vapidPublicKey: '', vapidPrivateKey: '' } });
    await new Promise<void>((r) => uncfg.server.listen(0, '127.0.0.1', r));
    const uBase = `http://127.0.0.1:${(uncfg.server.address() as AddressInfo).port}`;
    try {
      expect(await (await fetch(`${uBase}/api/push/config`, { headers: { Authorization: 'Bearer owner-secret' } })).json()).toEqual({ configured: false, vapidPublicKey: null });
      const subRes = await fetch(`${uBase}/api/push/subscriptions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' }, body: JSON.stringify({ workspaceId: 'personal', endpoint: 'https://push.example.com/1', keys: clientKeys }) });
      expect([subRes.status, (await subRes.json()).configured]).toEqual([503, false]);
    } finally { await uncfg.close(); }

    const lookupImpl = async (host: string) => (host === 'internal.example.com' ? ['10.0.0.5'] : ['93.184.216.34']);
    hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', googleAuth: { sessionSecret: 'test-sec', userWorkspaces: { 'angel@example.com': ['angel'] } }, webPush: { vapidPublicKey: keys.vapidPublicKey, vapidPrivateKey: keys.vapidPrivateKeyRaw, lookupImpl } });
    await new Promise<void>((r) => hub!.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    await hub.store.saveUserSession({ id: 's-angel', email: 'angel@example.com', name: 'Angel', picture: null, allowedWorkspaces: ['angel'], isAdmin: false, expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: new Date().toISOString() });
    const angelH = { 'Content-Type': 'application/json', Origin: base, Cookie: cookie('s-angel') };

    expect((await fetch(`${base}/api/push/config`)).status).toBe(401);
    expect(await (await fetch(`${base}/api/push/config`, { headers: { Authorization: 'Bearer owner-secret' } })).json()).toEqual({ configured: true, vapidPublicKey: keys.vapidPublicKey });
    expect((await fetch(`${base}/api/push/subscriptions`, { method: 'POST', headers: angelH, body: JSON.stringify({ workspaceId: 'personal', endpoint: 'https://push.example.com/a', keys: clientKeys }) })).status).toBe(403);
    for (const bad of ['http://push.example.com/1', 'https://127.0.0.1/1', 'https://169.254.169.254/latest', 'https://localhost/1', 'https://internal.example.com/1']) {
      expect((await fetch(`${base}/api/push/subscriptions`, { method: 'POST', headers: angelH, body: JSON.stringify({ workspaceId: 'angel', endpoint: bad, keys: clientKeys }) })).status).toBe(400);
    }
    expect(await validatePushEndpoint('https://10.1.2.3/push', lookupImpl)).toBeNull();

    expect((await fetch(`${base}/api/push/subscriptions`, { method: 'POST', headers: angelH, body: JSON.stringify({ workspaceId: 'angel', endpoint: 'https://push.example.com/1', keys: { p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0xff)]).toString('base64url'), auth: clientKeys.auth } }) })).status).toBe(400);
    const endpoint = 'https://fcm.googleapis.com/fcm/send/sub-1';
    expect((await fetch(`${base}/api/push/subscriptions`, { method: 'POST', headers: angelH, body: JSON.stringify({ workspaceId: 'angel', endpoint, keys: clientKeys }) })).status).toBe(201);
    expect((await (await fetch(`${base}/api/push/config?workspaceId=angel`, { headers: angelH })).json()).subscribedEndpoints).toEqual([endpoint]);
    expect((await fetch(`${base}/api/push/subscriptions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' }, body: JSON.stringify({ workspaceId: 'angel', endpoint, keys: clientKeys }) })).status).toBe(409);
    expect(await hub.store.listPushSubscriptionsForWorkspace('angel')).toHaveLength(1);
    expect(await (await fetch(`${base}/api/push/subscriptions`, { method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' }, body: JSON.stringify({ endpoint }) })).json()).toEqual({ ok: true, deleted: false });
    expect(await (await fetch(`${base}/api/push/subscriptions`, { method: 'DELETE', headers: angelH, body: JSON.stringify({ endpoint }) })).json()).toEqual({ ok: true, deleted: true });
    expect(await hub.store.listPushSubscriptionsForWorkspace('angel')).toHaveLength(0);
  });

  it('dispatches signed VAPID RFC 8030 push notifications (raw & PEM) and auto-cleans 410 subscriptions', async () => {
    const keys = makeVapidKeys(), clientKeys = makeClientPushKeys(), store = new MemoryCouncilStore();
    expect(parseVapidPrivateKey(keys.vapidPrivateKeyPem, keys.vapidPublicKey)).not.toBeNull();
    const calls: Array<{ url: string; headers: Record<string, string>; bodyLen: number }> = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, bodyLen: init?.body instanceof Uint8Array ? init.body.byteLength : 0 });
      return new Response('', { status: String(url).includes('expired') ? 410 : 201 });
    });
    const svc = new WebPushService(store, { vapidPublicKey: keys.vapidPublicKey, vapidPrivateKey: keys.vapidPrivateKeyPem, vapidSubject: 'mailto:ops@councilit.ai', fetchImpl: fetchMock as unknown as typeof fetch, lookupImpl: async () => ['93.184.216.34'], canUserAccessWorkspace: async (email) => email !== 'revoked@x.com' });
    await store.savePushSubscription({ id: 'p1', userEmail: 'u@x.com', workspaceId: 'personal', endpoint: 'https://push.example.com/live', p256dh: clientKeys.p256dh, authSecret: clientKeys.auth, createdAt: new Date().toISOString() });
    await store.savePushSubscription({ id: 'p2', userEmail: 'u@x.com', workspaceId: 'personal', endpoint: 'https://push.example.com/expired', p256dh: clientKeys.p256dh, authSecret: clientKeys.auth, createdAt: new Date().toISOString() });
    await store.savePushSubscription({ id: 'p3', userEmail: 'revoked@x.com', workspaceId: 'personal', endpoint: 'https://push.example.com/revoked', p256dh: clientKeys.p256dh, authSecret: clientKeys.auth, createdAt: new Date().toISOString() });

    expect(await svc.notifyWorkspace('personal', { title: 'Council It', body: 'Draft ready', url: '/?council=c1' })).toEqual({ sent: 1, failed: 1, removed: 2 });
    expect([calls.length, calls[0].headers.TTL, calls[0].headers['Content-Encoding']]).toEqual([2, '3600', 'aes128gcm']);
    expect(calls[0].bodyLen).toBeGreaterThan(86);
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(calls[0].headers.Authorization ?? '');
    expect(m?.[2]).toBe(keys.vapidPublicKey);
    expect(JSON.parse(Buffer.from(m![1].split('.')[1], 'base64url').toString('utf8'))).toMatchObject({ aud: 'https://push.example.com', sub: 'mailto:ops@councilit.ai' });
    expect((await store.listPushSubscriptionsForWorkspace('personal')).map((s) => s.endpoint)).toEqual(['https://push.example.com/live']);
  });

  it('enforces auth, confidential block, 6 MB limit, 503 unconfigured, Whisper success, and 10/min rate limit on transcribe-audio', async () => {
    const whisperSpy = vi.fn(async () => new Response(JSON.stringify({ text: '  Should we buy the studio monitor?  ' }), { status: 200 }));
    hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', googleAuth: { sessionSecret: 'test-sec', userWorkspaces: { 'fam@example.com': ['family'], 'member@example.com': { workspaces: ['team', 'family'], finalizeWorkspaces: ['team'] } } }, cloudProviders: { openaiApiKey: 'sk-test', fetchImpl: whisperSpy as unknown as typeof fetch } });
    await new Promise<void>((r) => hub!.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    await hub.store.saveUserSession({ id: 's-fam', email: 'fam@example.com', name: 'Fam', picture: null, allowedWorkspaces: ['family'], isAdmin: false, expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: new Date().toISOString() });
    await hub.store.saveUserSession({ id: 's-mem', email: 'member@example.com', name: 'Member', picture: null, allowedWorkspaces: ['team', 'family'], isAdmin: false, expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: new Date().toISOString() });
    const b64 = Buffer.from('fake-webm-audio').toString('base64');
    const post = (headers: Record<string, string>, body: unknown) => fetch(`${base}/api/attachments/transcribe-audio`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

    expect((await post({}, { mimeType: 'audio/webm', contentBase64: b64 })).status).toBe(401);
    expect((await post({ Origin: base, Cookie: cookie('s-fam') }, { mimeType: 'audio/webm', contentBase64: b64 })).status).toBe(403);
    expect((await post({ Authorization: 'Bearer owner-secret' }, { mimeType: 'audio/webm', contentBase64: b64, dataClass: 'confidential' })).status).toBe(400);
    expect((await post({ Authorization: 'Bearer owner-secret' }, { mimeType: 'audio/webm', contentBase64: Buffer.alloc(6 * 1024 * 1024 + 16, 1).toString('base64') })).status).toBe(413);
    expect(whisperSpy).not.toHaveBeenCalled();

    const ok = await post({ Origin: base, Cookie: cookie('s-mem') }, { mimeType: 'audio/webm;codecs=opus', contentBase64: b64, dataClass: 'personal_nonsensitive' });
    expect([ok.status, (await ok.json()).transcript, whisperSpy.mock.calls.length]).toEqual([200, 'Should we buy the studio monitor?', 1]);
    for (let i = 0; i < 10; i += 1) expect((await post({ Authorization: 'Bearer owner-secret' }, { mimeType: 'audio/wav', contentBase64: b64 })).status).toBe(200);
    expect((await post({ Authorization: 'Bearer owner-secret' }, { mimeType: 'audio/wav', contentBase64: b64 })).status).toBe(429);

    await hub.close();
    hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', cloudProviders: { openaiApiKey: '' } });
    await new Promise<void>((r) => hub!.server.listen(0, '127.0.0.1', r));
    const base2 = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    expect((await fetch(`${base2}/api/attachments/transcribe-audio`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' }, body: JSON.stringify({ mimeType: 'audio/ogg', contentBase64: b64 }) })).status).toBe(503);
  });
});
