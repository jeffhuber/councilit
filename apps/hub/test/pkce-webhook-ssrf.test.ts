import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCouncil } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';
import { WakeDispatcher, type RunnerBroker } from '../src/wakes.js';
import { resolveSafeWebhookTarget } from '../src/webhook-safety.js';

describe('OAuth authorize requires PKCE', () => {
  let hub: HubInstance;
  let baseUrl: string;
  const ownerKey = 'pkce-owner-secret';
  const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
  let clientId = '';

  beforeAll(async () => {
    hub = createHubApp({ ownerAdminKey: ownerKey, publicBaseUrl: 'http://localhost' });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const reg = await fetch(`${baseUrl}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirectUri] }) });
    clientId = ((await reg.json()) as { client_id: string }).client_id;
  });
  afterAll(async () => { await hub.close(); });

  it('rejects GET and POST /oauth/authorize without a valid code_challenge', async () => {
    const good = createHash('sha256').update('v'.repeat(50)).digest('base64url');
    for (const challenge of ['', 'short', `${'a'.repeat(42)}=`, 'a'.repeat(129)]) {
      const get = await fetch(`${baseUrl}/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge })}`);
      expect(get.status, challenge).toBe(400);
      const post = await fetch(`${baseUrl}/oauth/authorize`, {
        method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, seat_id: 'pkce-seat', owner_key: ownerKey }),
      });
      expect(post.status, challenge).toBe(400);
    }
    const plainPost = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: good, code_challenge_method: 'plain', seat_id: 'pkce-seat', owner_key: ownerKey }),
    });
    expect(plainPost.status).toBe(400);
    const plain = await fetch(`${baseUrl}/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: good, code_challenge_method: 'plain' })}`);
    expect(plain.status).toBe(400);
    const ok = await fetch(`${baseUrl}/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: good, code_challenge_method: 'S256' })}`);
    expect(ok.status).toBe(200);
  });

  it('never redeems a stored code with an empty challenge', async () => {
    const store = new MemoryCouncilStore();
    await store.saveOAuthCode({ code: 'ci_code_empty', clientId: 'c', redirectUri: redirectUri, codeChallenge: '', seatId: 's', vendor: 'custom', workspaceId: 'personal', scopes: ['council:read'], expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const anyVerifier = createHash('sha256').update('attacker').digest('base64url');
    const emptyHash = createHash('sha256').update('').digest('base64url');
    await hub.store.saveOAuthCode({ code: 'ci_code_nov', clientId, redirectUri, codeChallenge: emptyHash, seatId: 's', vendor: 'custom', workspaceId: 'personal', scopes: ['council:read'], expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const noVerifier = await fetch(`${baseUrl}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', code: 'ci_code_nov', client_id: clientId, redirect_uri: redirectUri }) });
    expect(noVerifier.status).toBe(400);
    expect(((await noVerifier.json()) as { error: string }).error).toBe('invalid_request');
    expect(await store.consumeOAuthCode('ci_code_empty', { clientId: 'c', redirectUri: redirectUri, codeChallenge: anyVerifier })).toBeNull();
  });
});

describe('SEP-3415 webhook SSRF guards', () => {
  const publicLookup = async () => ['93.184.216.34'];

  it('rejects local, private, and privately-resolving webhook URLs unless local dev allows localhost', async () => {
    const loopbackLookup = async () => ['127.0.0.1'];
    await expect(resolveSafeWebhookTarget('http://localhost:8787/x', { lookupImpl: publicLookup })).rejects.toThrow();
    await expect(resolveSafeWebhookTarget('https://127.0.0.1/x', { lookupImpl: publicLookup })).rejects.toThrow();
    await expect(resolveSafeWebhookTarget('https://10.0.0.1/x', { lookupImpl: publicLookup })).rejects.toThrow();
    await expect(resolveSafeWebhookTarget('https://[::1]/x', { lookupImpl: publicLookup })).rejects.toThrow();
    await expect(resolveSafeWebhookTarget('https://rebind.example/x', { lookupImpl: loopbackLookup })).rejects.toThrow();
    await expect(resolveSafeWebhookTarget('https://10.0.0.1/x', { allowLocal: true })).rejects.toThrow();
    expect((await resolveSafeWebhookTarget('https://hooks.example/x', { lookupImpl: publicLookup })).resolvedIp).toBe('93.184.216.34');
    expect((await resolveSafeWebhookTarget('http://localhost:8787/x', { allowLocal: true })).resolvedIp).toBeNull();
  });

  it('rejects private webhook URLs at events/subscribe on a production Hub', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const hub = createHubApp({ ownerAdminKey: 'prod-webhook-owner-key', publicBaseUrl: 'https://councilit.example', urlLookupImpl: async (h) => (h === 'rebind.example' ? ['127.0.0.1'] : ['93.184.216.34']) });
    process.env.NODE_ENV = prev;
    try {
      await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
      const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
      const { rawToken } = await hub.auth.issueSeatToken({ workspaceId: 'personal', councilId: null, seatId: 'owner-sub', vendor: 'custom', scopes: ['council:read', 'council:post', 'council:owner'] });
      const subscribe = async (webhook_url: string) => {
        const res = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/subscribe', params: { webhook_url } }) });
        return (await res.json()) as { result?: unknown; error?: { code: number } };
      };
      for (const url of ['http://localhost:8787/x', 'https://10.0.0.1/x', 'https://rebind.example/x']) {
        expect((await subscribe(url)).error?.code, url).toBe(-32602);
      }
      expect((await subscribe('https://hooks.example/x')).result).toBeDefined();
    } finally {
      await hub.close();
    }
  });

  describe('delivery', () => {
    let server: Server;
    let port = 0;
    const hits: string[] = [];
    beforeAll(async () => {
      server = createServer((req, res) => {
        hits.push(req.url ?? '');
        if (req.url === '/redirect') { res.writeHead(302, { Location: `http://127.0.0.1:${port}/internal` }); res.end(); return; }
        res.writeHead(204); res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

    const council = createCouncil({
      id: 'CI-HOOK-1', workspaceId: 'personal', title: 'Hook', problem: 'Webhook redirect test.', budgetCapUsd: 1, allowPaidCloudSeats: true, chairSeatId: 'chair',
      seats: [{ seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', modelId: 'h', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 }],
    });
    const deliver = async (webhookUrl: string, allowLocalWebhooks: boolean) => {
      const store = new MemoryCouncilStore();
      await store.saveSubscription({ id: `sub_${webhookUrl.length}_${allowLocalWebhooks}`, workspaceId: 'personal', councilId: council.id, seatId: 'owner', tokenId: null, isAdmin: true, eventTypes: ['*'], webhookUrl, signingSecret: 'whsec_test', active: true, createdAt: new Date().toISOString() });
      const broker: RunnerBroker = { isOnline: () => false, dispatch: () => false };
      const out = await new WakeDispatcher(store, broker, { allowLocalWebhooks }).dispatch({ eventType: 'council.steered', council, targetSeats: [], detail: 'test' });
      return out.find((r) => r.channel === 'sep3415_webhook')!;
    };

    it('does not follow 3xx redirects and treats them as failures', async () => {
      const result = await deliver(`http://127.0.0.1:${port}/redirect`, true);
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('302');
      expect(hits).toEqual(['/redirect']);
      expect((await deliver(`http://127.0.0.1:${port}/ok`, true)).ok).toBe(true);
    });

    it('re-validates stored webhook URLs at delivery time', async () => {
      hits.length = 0;
      const result = await deliver(`http://127.0.0.1:${port}/stored`, false);
      expect(result.ok).toBe(false);
      expect(hits).toEqual([]);
    });
  });
});
