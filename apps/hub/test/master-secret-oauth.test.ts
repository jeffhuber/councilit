import { createHash, createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { deriveHkdfKey, resolveHubSecrets } from '../src/secrets.js';
import { createHubApp } from '../src/server.js';

describe('Milestone 5a: COUNCIL_MASTER_SECRET (HKDF-SHA256) & Session-Backed MCP OAuth', () => {
  it('derives domain-separated HKDF keys, accepts legacy fallbacks, and rejects weak production secrets', () => {
    const master = 'super-strong-master-secret-32bytes-ok';
    const r = resolveHubSecrets({ masterSecret: master, isLocalDev: false, env: {} });
    expect(r.masterSecretConfigured).toBe(true);
    expect(r.ownerAdminKey).toBe(deriveHkdfKey(master, 'councilit:owner-bootstrap:v1', 'base64url'));
    expect(r.sessionSecret).toBe(deriveHkdfKey(master, 'councilit:session:v1', 'hex'));
    const pRun = r.getRunnerSecrets('personal');
    const tRun = r.getRunnerSecrets('triatomic');
    expect(pRun).toEqual([deriveHkdfKey(master, 'councilit:runner:personal:v1', 'base64url')]);
    expect(tRun).toEqual([deriveHkdfKey(master, 'councilit:runner:triatomic:v1', 'base64url')]);
    expect(new Set([r.ownerAdminKey, r.sessionSecret, pRun[0], tRun[0]]).size).toBe(4);

    const dual = resolveHubSecrets({
      masterSecret: master,
      isLocalDev: false,
      env: {
        COUNCIL_OWNER_KEY: 'legacy-owner',
        COUNCIL_SESSION_SECRET: 'legacy-sess',
        COUNCIL_RUNNER_SECRET: 'legacy-p-run',
        COUNCIL_RUNNER_SECRET_TRIATOMIC: 'legacy-t-run',
      },
    });
    expect(dual.ownerAdminKeys).toEqual(expect.arrayContaining([r.ownerAdminKey, 'legacy-owner']));
    expect(dual.sessionVerifySecrets).toEqual(expect.arrayContaining([r.sessionSecret, 'legacy-sess']));
    expect(dual.getRunnerSecrets('personal')).toContain('legacy-p-run');
    expect(dual.getRunnerSecrets('triatomic')).toContain('legacy-t-run');
    expect(dual.getRunnerSecrets('triatomic')).not.toContain('legacy-p-run');
    expect(dual.getRunnerSecrets('a'.repeat(2000))).toEqual([]);

    const wsOverride = resolveHubSecrets({
      masterSecret: master,
      isLocalDev: false,
      env: { COUNCIL_RUNNER_SECRET: 'old-global', COUNCIL_RUNNER_SECRET_PERSONAL: 'new-personal' },
    });
    expect(wsOverride.getRunnerSecrets('personal')).toContain('new-personal');
    expect(wsOverride.getRunnerSecrets('personal')).not.toContain('old-global');

    const wsBlankOverride = resolveHubSecrets({
      masterSecret: master,
      isLocalDev: false,
      env: { COUNCIL_RUNNER_SECRET: 'old-global', COUNCIL_RUNNER_SECRET_PERSONAL: '' },
    });
    expect(wsBlankOverride.getRunnerSecrets('personal')).not.toContain('old-global');

    expect(() => resolveHubSecrets({ masterSecret: 'too-short', isLocalDev: false, env: {} })).toThrow(/at least 16/);
    expect(() => resolveHubSecrets({ masterSecret: 'replace-with-strong-32-byte-random-master-secret', isLocalDev: false, env: {} })).toThrow(/non-placeholder/);
    expect(() => resolveHubSecrets({ masterSecret: 'dev-owner-key', isLocalDev: false, env: {} })).toThrow(/at least 16|non-placeholder/);
  });

  it('authenticates owner API, legacy session cookies, and workspace-isolated runner WS via master secret', async () => {
    const master = 'master-secret-live-rotation-test-key-01';
    const legacySess = 'legacy-session-secret-before-migration';
    const hub = createHubApp({
      masterSecret: master,
      publicBaseUrl: 'https://mcp.councilit.ai',
      googleAuth: {
        clientId: 'cid',
        clientSecret: 'csec',
        sessionSecret: legacySess,
        userWorkspaces: { 'owner@example.com': { workspaces: ['personal', 'family', 'triatomic'], isAdmin: true } },
      },
    });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (hub.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const derivedOwner = deriveHkdfKey(master, 'councilit:owner-bootstrap:v1', 'base64url');
      expect((await fetch(`${baseUrl}/api/councils`, { headers: { Authorization: `Bearer ${derivedOwner}` } })).status).toBe(200);

      await hub.store.saveUserSession({
        id: 'sess_legacy_01',
        email: 'owner@example.com',
        name: 'Owner',
        picture: null,
        allowedWorkspaces: ['personal', 'family', 'triatomic'],
        isAdmin: true,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        createdAt: new Date().toISOString(),
      });
      const legacySig = createHmac('sha256', legacySess).update('sess_legacy_01').digest('base64url');
      const legacyCookie = `ci_session=${encodeURIComponent(`sess_legacy_01.${legacySig}`)}`;
      const me = (await (await fetch(`${baseUrl}/auth/me`, { headers: { Cookie: legacyCookie } })).json()) as { authenticated: boolean; user: { email: string } | null };
      expect(me.authenticated).toBe(true);
      expect(me.user?.email).toBe('owner@example.com');

      const personalRunner = deriveHkdfKey(master, 'councilit:runner:personal:v1', 'base64url');
      const wsGood = new WebSocket(`ws://127.0.0.1:${port}/ws/runner`, { headers: { Authorization: `Bearer ${personalRunner}`, 'X-Runner-Workspace': 'personal' } });
      await new Promise<void>((res, rej) => { wsGood.once('open', () => res()); wsGood.once('error', rej); });
      await new Promise((r) => setTimeout(r, 40));
      const health = (await (await fetch(`${baseUrl}/health?workspace=personal`)).json()) as Record<string, unknown>;
      expect(wsGood.readyState).toBe(WebSocket.OPEN);
      expect(health.ok).toBe(true);
      expect(health).not.toHaveProperty('runnerOnline');
      expect(((await (await fetch(`${baseUrl}/api/capabilities?workspace=personal`, { headers: { Cookie: legacyCookie } })).json()) as { runnerOnline: boolean }).runnerOnline).toBe(true);
      wsGood.close();

      const wsCross = new WebSocket(`ws://127.0.0.1:${port}/ws/runner`, { headers: { Authorization: `Bearer ${personalRunner}`, 'X-Runner-Workspace': 'triatomic' } });
      expect(await new Promise<number>((res) => wsCross.once('close', (code) => res(code)))).toBe(1008);

      // Oversized/invalid workspace header fails closed (1008) without crashing the Hub
      const wsBadWs = new WebSocket(`ws://127.0.0.1:${port}/ws/runner`, { headers: { Authorization: `Bearer ${personalRunner}`, 'X-Runner-Workspace': 'x'.repeat(1500) } });
      expect(await new Promise<number>((res) => wsBadWs.once('close', (code) => res(code)))).toBe(1008);
    } finally {
      await hub.close();
    }
  });

  it('supports 1-click session MCP OAuth approval with Google return_to, parent cookie domain, and CSRF guard', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (url.includes('openidconnect.googleapis.com/v1/userinfo')) return new Response(JSON.stringify({ email: 'owner@example.com', email_verified: true, name: 'Jeff' }), { status: 200 });
      return new Response('not found', { status: 404 });
    };
    const hub = createHubApp({
      masterSecret: 'oauth-session-test-master-secret-999',
      publicBaseUrl: 'https://mcp.councilit.ai',
      googleAuth: {
        clientId: 'cid',
        clientSecret: 'csec',
        sessionCookieDomain: '.councilit.ai',
        userWorkspaces: { 'owner@example.com': { workspaces: ['personal', 'family', 'triatomic'], isAdmin: true } },
        fetchImpl: mockFetch,
      },
    });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const aiHeaders = { 'X-Forwarded-Host': 'councilit.ai', 'X-Forwarded-Proto': 'https' };
    const mcpHeaders = { 'X-Forwarded-Host': 'mcp.councilit.ai', 'X-Forwarded-Proto': 'https' };
    try {
      const reg = (await (await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Gemini Connector', redirect_uris: ['https://gemini.google.com/oauth/callback'] }),
      })).json()) as { client_id: string };
      const verifier = 'pkce-verifier-m5a-test-1234567890-abcdefghij';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const authQuery = new URLSearchParams({ client_id: reg.client_id, redirect_uri: 'https://gemini.google.com/oauth/callback', state: 'st_m5a', code_challenge: challenge }).toString();

      const unauthHtml = await (await fetch(`${baseUrl}/oauth/authorize?${authQuery}`, { headers: mcpHeaders })).text();
      expect(unauthHtml).toContain('Sign in with Google to approve');
      expect(unauthHtml).toContain('https://councilit.ai/auth/google/start?return_to=');
      expect(unauthHtml).toContain('<option value="google" selected>google</option>');

      // Open redirect in return_to is ignored
      const badStart = await fetch(`${baseUrl}/auth/google/start?return_to=${encodeURIComponent('https://evil.example/oauth/authorize?client_id=x')}`, { headers: aiHeaders, redirect: 'manual' });
      const badCb = await fetch(`${baseUrl}/auth/google/callback?code=abc&state=${new URL(badStart.headers.get('location')!).searchParams.get('state')!}`, {
        headers: { ...aiHeaders, Cookie: badStart.headers.get('set-cookie')!.split(';')[0] }, redirect: 'manual',
      });
      expect(badCb.headers.get('location')).toBe('/');

      // Valid return_to back to mcp.councilit.ai sets Domain=.councilit.ai session cookie
      const targetAuthUrl = `https://mcp.councilit.ai/oauth/authorize?${authQuery}`;
      const startRes = await fetch(`${baseUrl}/auth/google/start?return_to=${encodeURIComponent(targetAuthUrl)}`, { headers: aiHeaders, redirect: 'manual' });
      expect(new URL(startRes.headers.get('location')!).searchParams.get('redirect_uri')).toBe('https://councilit.ai/auth/google/callback');
      const cbRes = await fetch(`${baseUrl}/auth/google/callback?code=abc&state=${new URL(startRes.headers.get('location')!).searchParams.get('state')!}`, {
        headers: { ...aiHeaders, Cookie: startRes.headers.get('set-cookie')!.split(';')[0] }, redirect: 'manual',
      });
      expect(cbRes.headers.get('location')).toBe(targetAuthUrl);
      const rawSetCookie = cbRes.headers.getSetCookie().find((c) => c.startsWith('ci_session='))!;
      expect(rawSetCookie).toContain('Domain=.councilit.ai');
      const sessionCookie = rawSetCookie.split(';')[0];

      const authHtml = await (await fetch(`${baseUrl}/oauth/authorize?${authQuery}`, { headers: { ...mcpHeaders, Cookie: sessionCookie } })).text();
      expect(authHtml).toContain('approve in 1 click');
      expect(authHtml).not.toContain('name="owner_key"');
      const csrfToken = authHtml.match(/name="csrf_token"\s+value="([^"]+)"/)![1];

      const postBody = { client_id: reg.client_id, redirect_uri: 'https://gemini.google.com/oauth/callback', state: 'st_m5a', code_challenge: challenge, seat_id: 'gemini-tasks', vendor: 'google', workspace_id: 'personal' };
      const postHeaders = { ...mcpHeaders, Cookie: sessionCookie, Origin: 'https://mcp.councilit.ai', 'Content-Type': 'application/x-www-form-urlencoded' };
      expect((await fetch(`${baseUrl}/oauth/authorize`, { method: 'POST', redirect: 'manual', headers: postHeaders, body: new URLSearchParams(postBody) })).status).toBe(403);

      const okPost = await fetch(`${baseUrl}/oauth/authorize`, { method: 'POST', redirect: 'manual', headers: postHeaders, body: new URLSearchParams({ ...postBody, csrf_token: csrfToken }) });
      expect(okPost.status).toBe(302);
      const code = new URL(okPost.headers.get('location')!).searchParams.get('code')!;
      const tokJson = (await (await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: 'https://gemini.google.com/oauth/callback', client_id: reg.client_id, code_verifier: verifier }),
      })).json()) as { access_token: string; scope: string };
      expect(tokJson.access_token.startsWith('ci_seat_')).toBe(true);
      expect(tokJson.scope).toContain('council:vendor_verified');

      const logout = await fetch(`${baseUrl}/auth/logout`, { method: 'POST', headers: { ...aiHeaders, Cookie: sessionCookie, Origin: 'https://councilit.ai' } });
      const cleared = logout.headers.getSetCookie();
      expect(cleared.some((c) => c.startsWith('ci_session=') && c.includes('Max-Age=0') && !c.includes('Domain='))).toBe(true);
      expect(cleared.some((c) => c.startsWith('ci_session=') && c.includes('Max-Age=0') && c.includes('Domain=.councilit.ai'))).toBe(true);

      // Browser visits to mcp.councilit.ai/?council=... redirect cleanly to canonical https://councilit.ai/?council=...
      const rootBounce = await fetch(`${baseUrl}/?council=CI-308110`, { headers: mcpHeaders, redirect: 'manual' });
      expect([rootBounce.status, rootBounce.headers.get('location')]).toEqual([302, 'https://councilit.ai/?council=CI-308110']);

      // /auth/google/start on mcp.councilit.ai bounces to councilit.ai (avoiding redirect_uri_mismatch), stripping invalid return_to and preserving valid shared-cookie return_to
      const googleStartBounce = await fetch(`${baseUrl}/auth/google/start`, { headers: mcpHeaders, redirect: 'manual' });
      expect([googleStartBounce.status, googleStartBounce.headers.get('location')]).toEqual([302, 'https://councilit.ai/auth/google/start']);

      const evilBounce = await fetch(`${baseUrl}/auth/google/start?return_to=${encodeURIComponent('https://evil.example/oauth/authorize?client_id=x')}`, { headers: mcpHeaders, redirect: 'manual' });
      expect([evilBounce.status, evilBounce.headers.get('location')]).toEqual([302, 'https://councilit.ai/auth/google/start']);

      const validBounce = await fetch(`${baseUrl}/auth/google/start?return_to=${encodeURIComponent(`/oauth/authorize?${authQuery}`)}`, { headers: mcpHeaders, redirect: 'manual' });
      expect(validBounce.status).toBe(302);
      expect(validBounce.headers.get('location')).toBe(`https://councilit.ai/auth/google/start?return_to=${encodeURIComponent(targetAuthUrl)}`);

      // Relative return_to that would exceed 2048 chars once expanded to absolute URL does not break downstream validation
      const longRelReturnTo = `/oauth/authorize?${authQuery}&pad=${'a'.repeat(2035 - `/oauth/authorize?${authQuery}&pad=`.length)}`;
      expect(longRelReturnTo.length).toBeLessThanOrEqual(2048);
      const longStart = await fetch(`${baseUrl}/auth/google/start?return_to=${encodeURIComponent(longRelReturnTo)}`, { headers: mcpHeaders, redirect: 'manual' });
      expect(longStart.status).toBe(302);
      expect(longStart.headers.get('location')).toMatch(/^https:\/\/accounts\.google\.com\//);

      // MCP council_start emits canonical https://councilit.ai/?council=... while OAuth metadata stays on https://mcp.councilit.ai
      const ownerToken = deriveHkdfKey('oauth-session-test-master-secret-999', 'councilit:owner-bootstrap:v1', 'base64url');
      const mcpStart = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { ...mcpHeaders, 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'council_start', arguments: { title: 'Canonical URL Test', problem: 'Verify canonical War Room link.' } } }),
      });
      expect(mcpStart.status).toBe(200);
      const mcpBody = (await mcpStart.json()) as { result: { content: Array<{ text: string }> } };
      const parsedStart = JSON.parse(mcpBody.result.content[0].text) as { councilId: string; warRoomUrl: string };
      expect(parsedStart.warRoomUrl).toBe(`https://councilit.ai/?council=${parsedStart.councilId}`);
      const meta = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, { headers: mcpHeaders })).json()) as { issuer: string };
      expect(meta.issuer).toBe('https://mcp.councilit.ai');
    } finally {
      await hub.close();
    }

    // Fail closed: unlisted mcp.<root> never redirects to an unapproved root host
    const unlistedHub = createHubApp({
      masterSecret: 'oauth-session-test-master-secret-999',
      publicBaseUrl: 'https://mcp.unlisted.example',
      googleAuth: { clientId: 'cid', clientSecret: 'csec' },
    });
    await new Promise<void>((resolve) => unlistedHub.server.listen(0, '127.0.0.1', () => resolve()));
    const unlistedUrl = `http://127.0.0.1:${(unlistedHub.server.address() as AddressInfo).port}`;
    try {
      expect(unlistedHub.auth.getWarRoomBaseUrl()).toBe('https://mcp.unlisted.example');
      const startRes = await fetch(`${unlistedUrl}/auth/google/start`, {
        headers: { 'X-Forwarded-Host': 'mcp.unlisted.example', 'X-Forwarded-Proto': 'https' },
        redirect: 'manual',
      });
      expect(startRes.status).toBe(302);
      expect(startRes.headers.get('location')).toMatch(/^https:\/\/accounts\.google\.com\//);
    } finally {
      await unlistedHub.close();
    }

    // Without shared sessionCookieDomain, an active host-only session on mcp.councilit.ai is not stranded by GET / redirect, while unauthenticated visitors still bounce
    const hostOnlySecret = 'host-only-session-test-secret-999';
    const hostOnlyHub = createHubApp({
      masterSecret: hostOnlySecret,
      publicBaseUrl: 'https://mcp.councilit.ai',
      googleAuth: {
        sessionSecret: hostOnlySecret,
        userWorkspaces: { 'owner@example.com': { workspaces: ['personal'], isAdmin: true } },
      },
    });
    await new Promise<void>((resolve) => hostOnlyHub.server.listen(0, '127.0.0.1', () => resolve()));
    const hostOnlyUrl = `http://127.0.0.1:${(hostOnlyHub.server.address() as AddressInfo).port}`;
    try {
      const unauthRoot = await fetch(`${hostOnlyUrl}/?council=CI-308110`, { headers: mcpHeaders, redirect: 'manual' });
      expect([unauthRoot.status, unauthRoot.headers.get('location')]).toEqual([302, 'https://councilit.ai/?council=CI-308110']);

      await hostOnlyHub.store.saveUserSession({
        id: 'sess_host_only_magic',
        email: 'owner@example.com',
        name: 'Owner',
        picture: null,
        allowedWorkspaces: ['personal'],
        isAdmin: true,
        authMethod: 'magic_link',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        createdAt: new Date().toISOString(),
      });
      const sig = createHmac('sha256', hostOnlySecret).update('sess_host_only_magic').digest('base64url');
      const authRoot = await fetch(`${hostOnlyUrl}/`, {
        headers: { ...mcpHeaders, Cookie: `ci_session=sess_host_only_magic.${sig}` },
        redirect: 'manual',
      });
      expect(authRoot.status).not.toBe(302);
    } finally {
      await hostOnlyHub.close();
    }
  });
});
