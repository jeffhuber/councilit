import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('OAuth DCR redirect URI hardening', () => {
  let hub: HubInstance;
  let baseUrl: string;
  const ownerKey = 'test-owner-secret';
  const verifier = 'dcr-hardening-verifier-1234567890abcdef-ghij';
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  beforeAll(async () => {
    hub = createHubApp({ ownerAdminKey: ownerKey, publicBaseUrl: 'http://localhost' });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await hub.close();
  });

  const register = (body: unknown) =>
    fetch(`${baseUrl}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const approve = async (clientId: string, redirectUri: string, extra: Record<string, string> = {}) => {
    const res = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, seat_id: 'dcr-seat', workspace_id: 'personal', owner_key: ownerKey, ...extra }),
    });
    expect(res.status).toBe(302);
    const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
    const tok = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier }),
    });
    expect(tok.status).toBe(200);
    return ((await tok.json()) as { scope: string }).scope.split(' ');
  };

  it('rejects non-https, credentialed, fragment, and excessive redirect URIs at registration', async () => {
    for (const uri of ['http://evil.example/cb', 'javascript:alert(1)', 'data:text/html,hi', 'ftp://evil.example/cb', 'https://user:pw@evil.example/cb', 'https://evil.example/cb#frag', 'https://evil.example/c\nb', 'http://[::1]:8080/cb', 'not a url']) {
      const res = await register({ client_name: 'Claude', redirect_uris: [uri] });
      expect(res.status, uri).toBe(400);
    }
    const tooMany = await register({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a${i}.example/cb`) });
    expect(tooMany.status).toBe(400);
    const loopback = await register({ client_name: 'CLI', redirect_uris: ['http://127.0.0.1:33418/callback', 'http://localhost:8080/cb'] });
    expect(loopback.status).toBe(201);
    const longName = (await (await register({ client_name: 'x'.repeat(500), redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] })).json()) as { client_name: string };
    expect(longName.client_name.length).toBeLessThanOrEqual(64);
  });

  it('warns on untrusted callback hosts and never grants council:owner unless explicitly ticked', async () => {
    const evilUri = 'https://evil.example/cb';
    const { client_id } = (await (await register({ client_name: 'Claude', redirect_uris: [evilUri] })).json()) as { client_id: string };
    const html = await (await fetch(`${baseUrl}/oauth/authorize?${new URLSearchParams({ client_id, redirect_uri: evilUri, code_challenge: challenge })}`)).text();
    expect(html).toContain('data-oauth-warning="untrusted-callback"');
    expect(html).toContain('<strong><code>evil.example</code></strong>');
    expect(html).toMatch(/name="grant_owner" value="on" \/>/);

    const defaultScopes = await approve(client_id, evilUri);
    expect(defaultScopes).not.toContain('council:owner');
    expect(defaultScopes).toEqual(expect.arrayContaining(['council:read', 'council:post', 'council:oauth']));
    expect(await approve(client_id, evilUri, { grant_owner: 'on' })).toContain('council:owner');

    const trustedUri = 'https://claude.ai/api/mcp/auth_callback';
    const trusted = (await (await register({ client_name: 'Claude', redirect_uris: [trustedUri] })).json()) as { client_id: string };
    const trustedHtml = await (await fetch(`${baseUrl}/oauth/authorize?${new URLSearchParams({ client_id: trusted.client_id, redirect_uri: trustedUri, code_challenge: challenge })}`)).text();
    expect(trustedHtml).not.toContain('data-oauth-warning');
    expect(trustedHtml).toContain('name="grant_owner" value="on" checked');
  });

  it('rate-limits /oauth/register per client IP', async () => {
    const limited = createHubApp({ ownerAdminKey: ownerKey, publicBaseUrl: 'http://localhost' });
    await new Promise<void>((resolve) => limited.server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(limited.server.address() as AddressInfo).port}`;
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 21; i++) {
        const res = await fetch(`${url}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://claude.ai/cb'] }) });
        statuses.push(res.status);
      }
      expect(statuses.slice(0, 20).every((s) => s === 201)).toBe(true);
      expect(statuses[20]).toBe(429);
    } finally {
      await limited.close();
    }
  });
});
