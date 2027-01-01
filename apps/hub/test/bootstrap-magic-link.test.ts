import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { hashToken } from '../src/auth.js';
import type { MagicLinkEmailPayload } from '../src/routes/magic-auth.js';
import { createHubApp, type HubInstance, type HubOptions } from '../src/server.js';

describe('Milestone 6: First-Run Owner Bootstrap & Email Magic Link Login', () => {
  const hubs: HubInstance[] = [];
  const startHub = async (opts: HubOptions) => {
    const hub = createHubApp(opts);
    hubs.push(hub);
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    return { hub, baseUrl: `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}` };
  };
  const postJson = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  afterEach(async () => { while (hubs.length) await hubs.pop()!.close(); });

  it('bootstraps fresh Hub with COUNCIL_MASTER_SECRET, grants full admin access, blocks DB admin elevation, and rejects second claim', async () => {
    const masterSecret = 'm6-strong-master-secret-32-bytes-ok';
    const { baseUrl } = await startHub({ masterSecret, publicBaseUrl: 'http://localhost', googleAuth: { userWorkspaces: {} }, magicAuth: { resendApiKey: '' } });

    expect(await (await fetch(`${baseUrl}/api/bootstrap/status`)).json()).toMatchObject({ needsBootstrap: true, hasMasterSecret: true, authOptions: { googleSignInEnabled: false, magicLinkEnabled: false } });
    expect(await (await fetch(`${baseUrl}/auth/me`)).json()).toMatchObject({ needsBootstrap: true, magicLinkEnabled: false });
    expect(await (await fetch(`${baseUrl}/api/capabilities`)).json()).toMatchObject({ needsBootstrap: true, magicLinkEnabled: false });

    expect((await postJson(`${baseUrl}/api/bootstrap/claim`, { bootstrapSecret: 'wrong-secret', email: 'founder@example.com' })).status).toBe(403);
    const claim = await postJson(`${baseUrl}/api/bootstrap/claim`, { bootstrapSecret: masterSecret, email: 'Founder@Example.com', displayName: 'Founder' });
    expect(claim.status).toBe(200);
    const cookie = claim.headers.getSetCookie().find((c) => c.startsWith('ci_session='))!.split(';')[0];
    expect(await claim.json()).toMatchObject({ ok: true, user: { email: 'founder@example.com', isAdmin: true, authMethod: 'bootstrap' } });

    // Bootstrapped owner has full admin access to /api/admin/users and /api/settings; ordinary DB users cannot become admin
    const listRes = await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: cookie } });
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as { users: Array<{ email: string; isAdmin: boolean }> }).users).toEqual([expect.objectContaining({ email: 'founder@example.com', isAdmin: true })]);
    expect((await postJson(`${baseUrl}/api/admin/users`, { email: 'guest@example.com', allowedWorkspaces: ['family'], isAdmin: true }, { Cookie: cookie })).status).toBe(400);
    expect(await (await fetch(`${baseUrl}/api/settings?workspace=personal`, { headers: { Cookie: cookie } })).json()).toMatchObject({ canManage: true });

    // Cross-origin CSRF on bootstrap session mutation is blocked; second claim returns 409
    expect((await postJson(`${baseUrl}/api/admin/users`, { email: 'guest@example.com', allowedWorkspaces: ['family'], isAdmin: false }, { Cookie: cookie, Origin: 'https://evil.example' })).status).toBe(403);
    const second = await postJson(`${baseUrl}/api/bootstrap/claim`, { bootstrapSecret: masterSecret, email: 'second@example.com' });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: 'already_bootstrapped' });
  });

  it('enforces single-winner atomic concurrent bootstrap, rejects unconfigured prod takeover, and disables bootstrap on env-seeded Hubs', async () => {
    const masterSecret = 'm6-concurrent-bootstrap-secret-32b';
    const fresh = await startHub({ masterSecret, publicBaseUrl: 'http://localhost', googleAuth: { userWorkspaces: {} } });
    const [r1, r2] = await Promise.all([
      postJson(`${fresh.baseUrl}/api/bootstrap/claim`, { bootstrapSecret: masterSecret, email: 'a@example.com' }),
      postJson(`${fresh.baseUrl}/api/bootstrap/claim`, { bootstrapSecret: masterSecret, email: 'b@example.com' }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    const prodNoSecret = await startHub({ publicBaseUrl: 'https://hub.example.com', ownerAdminKey: 'dev-owner-key', googleAuth: { userWorkspaces: {} } });
    expect((await postJson(`${prodNoSecret.baseUrl}/api/bootstrap/claim`, { bootstrapSecret: 'dev-owner-key', email: 'attacker@example.com' })).status).toBe(403);

    const seeded = await startHub({ masterSecret, publicBaseUrl: 'http://localhost', googleAuth: { userWorkspaces: { 'owner@councilit.ai': { workspaces: ['personal', 'family', 'triatomic'], isAdmin: true } } } });
    expect(await (await fetch(`${seeded.baseUrl}/api/bootstrap/status`)).json()).toMatchObject({ needsBootstrap: false });
    expect((await postJson(`${seeded.baseUrl}/api/bootstrap/claim`, { bootstrapSecret: masterSecret, email: 'intruder@example.com' })).status).toBe(409);
  });

  it('runs Email Magic Link flow with zero enumeration, prefetch-safe GET, single-use POST, CSRF guard, expiry, and revocation', async () => {
    const disabled = await startHub({ ownerAdminKey: 'owner-secret', publicBaseUrl: 'http://localhost', googleAuth: { userWorkspaces: {} }, magicAuth: { resendApiKey: '' } });
    expect((await postJson(`${disabled.baseUrl}/auth/magic/request`, { email: 'a@example.com' })).status).toBe(503);

    const sent: MagicLinkEmailPayload[] = [];
    const { hub, baseUrl } = await startHub({
      ownerAdminKey: 'owner-secret', publicBaseUrl: 'http://localhost',
      googleAuth: { userWorkspaces: { 'alice@example.com': { workspaces: ['personal', 'family'], isAdmin: true }, 'bob@example.com': ['family'] } },
      magicAuth: { magicLinkSender: async (p) => { sent.push(p); }, maxPerEmailPerWindow: 3 },
    });

    // Unauthorized email returns 200 with 0 emails sent (zero user enumeration)
    expect((await postJson(`${baseUrl}/auth/magic/request`, { email: 'stranger@example.com' })).status).toBe(200);
    expect(sent).toHaveLength(0);

    // Authorized email sends magic link; GET renders CSP-safe form without consuming token
    expect((await postJson(`${baseUrl}/auth/magic/request`, { email: 'alice@example.com' })).status).toBe(200);
    expect(sent).toHaveLength(1);
    const token = sent[0].token;
    const get1 = await fetch(`${baseUrl}/auth/magic/verify?token=${encodeURIComponent(token)}`);
    expect([get1.status, get1.headers.get('cache-control'), get1.headers.get('referrer-policy'), get1.headers.get('x-robots-tag')]).toEqual([200, 'no-store', 'no-referrer', 'noindex, nofollow']);
    const html = await get1.text();
    expect(html).toContain('method="POST" action="/auth/magic/verify"');
    expect(html).not.toContain('<script');
    expect((await fetch(`${baseUrl}/auth/magic/verify?token=${encodeURIComponent(token)}`)).status).toBe(200);

    // POST accepts same-origin Origin: null with verify cookie (Safari no-referrer), blocks cross-site, and sets ci_session
    const verifyCookie = get1.headers.getSetCookie().find((c) => c.startsWith('ci_magic_verify='))!.split(';')[0];
    expect((await fetch(`${baseUrl}/auth/magic/verify`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }, body: new URLSearchParams({ token }), redirect: 'manual' })).status).toBe(403);
    const post1 = await fetch(`${baseUrl}/auth/magic/verify`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null', Cookie: verifyCookie }, body: new URLSearchParams({ token }), redirect: 'manual' });
    expect([post1.status, post1.headers.get('location')]).toEqual([303, '/']);
    const cookie = post1.headers.getSetCookie().find((c) => c.startsWith('ci_session='))!.split(';')[0];
    expect(await (await fetch(`${baseUrl}/auth/me`, { headers: { Cookie: cookie } })).json()).toMatchObject({ authenticated: true, user: { email: 'alice@example.com', authMethod: 'magic_link', isAdmin: true } });
    expect((await postJson(`${baseUrl}/api/admin/users`, { email: 'x@example.com', allowedWorkspaces: ['family'] }, { Cookie: cookie, Origin: 'https://evil.example' })).status).toBe(403);

    // Reuse fails (400), expired fails (400), revoked user fails (403), rate limit returns 429
    expect((await postJson(`${baseUrl}/auth/magic/verify`, { token })).status).toBe(400);
    const expiredRaw = 'expired_magic_token_0123456789abcdef';
    await hub.store.saveMagicLinkToken({ tokenHash: hashToken(expiredRaw), email: 'alice@example.com', purpose: 'login', expiresAt: new Date(Date.now() - 1000).toISOString(), createdAt: new Date(Date.now() - 2000).toISOString() });
    expect((await postJson(`${baseUrl}/auth/magic/verify`, { token: expiredRaw })).status).toBe(400);

    await postJson(`${baseUrl}/auth/magic/request`, { email: 'bob@example.com' });
    const bobToken = sent[sent.length - 1].token;
    await hub.store.upsertUserAccess({ email: 'bob@example.com', displayName: 'Bob', allowedWorkspaces: [], isAdmin: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    expect((await postJson(`${baseUrl}/auth/magic/verify`, { token: bobToken })).status).toBe(403);

    await postJson(`${baseUrl}/auth/magic/request`, { email: 'alice@example.com' });
    await postJson(`${baseUrl}/auth/magic/request`, { email: 'alice@example.com' });
    expect((await postJson(`${baseUrl}/auth/magic/request`, { email: 'alice@example.com' })).status).toBe(429);

    // Delivery failure still returns generic 200 (zero user enumeration)
    const failing = await startHub({ ownerAdminKey: 'owner-secret', publicBaseUrl: 'http://localhost', googleAuth: { userWorkspaces: { 'alice@example.com': { workspaces: ['personal'], isAdmin: true } } }, magicAuth: { magicLinkSender: async () => { throw new Error('resend down'); } } });
    expect((await postJson(`${failing.baseUrl}/auth/magic/request`, { email: 'alice@example.com' })).status).toBe(200);
  });
});
