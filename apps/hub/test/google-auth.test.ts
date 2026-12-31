import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('Google Sign-In & Multi-User Workspace Isolation', () => {
  let hub: HubInstance;
  let baseUrl: string;
  let mockEmail = 'angel@example.com';
  let mockEmailVerified = true;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    }
    if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
      return new Response(
        JSON.stringify({ email: mockEmail, email_verified: mockEmailVerified, name: 'Angel' }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };

  beforeAll(async () => {
    hub = createHubApp({
      ownerAdminKey: 'owner-secret',
      publicBaseUrl: 'http://localhost',
      googleAuth: {
        clientId: 'cid',
        clientSecret: 'csec',
        userWorkspaces: { 'angel@example.com': { workspaces: ['angel', 'family'], finalizeWorkspaces: ['angel'] } },
        fetchImpl: mockFetch,
      },
    });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await hub.close();
  });

  it('signs Angel in via Google OAuth, guards host/CSRF/email_verified, and isolates angel/family from personal/triatomic', async () => {
    const baseSeat = [
      { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
    ];
    const seed = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { Authorization: 'Bearer owner-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'CI-PERSONAL-ONLY',
        workspaceId: 'personal',
        title: 'Jeff Private',
        problem: 'Private decision.',
        chairSeatId: 'hub-chair',
        seats: baseSeat,
      }),
    });
    expect(seed.status).toBe(201);

    // Public capabilities endpoint reports Google Sign-In enabled without leaking auth-only runnerOnline
    const caps = (await (await fetch(`${baseUrl}/api/capabilities`)).json()) as {
      googleSignInEnabled: boolean;
      runnerOnline: boolean;
    };
    expect(caps.googleSignInEnabled).toBe(true);
    expect(caps.runnerOnline).toBe(false);

    // Spoofed X-Forwarded-Host must be ignored in OAuth redirect_uri (falls back to publicBaseUrl)
    const spoofedStart = await fetch(`${baseUrl}/auth/google/start`, {
      headers: { 'X-Forwarded-Host': 'evil.attacker.example' },
      redirect: 'manual',
    });
    const spoofedRedirect = new URL(spoofedStart.headers.get('location')!).searchParams.get('redirect_uri');
    expect(spoofedRedirect).toBe('http://localhost/auth/google/callback');

    const runOAuth = async (email: string, emailVerified = true) => {
      mockEmail = email;
      mockEmailVerified = emailVerified;
      const start = await fetch(`${baseUrl}/auth/google/start`, { redirect: 'manual' });
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
      const cookie = start.headers.get('set-cookie')!.split(';')[0];
      return fetch(`${baseUrl}/auth/google/callback?code=abc&state=${state}`, {
        headers: { Cookie: cookie },
        redirect: 'manual',
      });
    };

    // Unlisted email and unverified email must be rejected
    expect((await runOAuth('stranger@example.com', true)).status).toBe(403);
    expect((await runOAuth('angel@example.com', false)).status).toBe(403);

    // Angel signs in cleanly
    const cb = await runOAuth('angel@example.com', true);
    expect(cb.status).toBe(302);
    const sessionCookie = cb.headers.getSetCookie().find((c) => c.startsWith('ci_session='))!.split(';')[0];

    const me = (await (await fetch(`${baseUrl}/auth/me`, { headers: { Cookie: sessionCookie } })).json()) as {
      authenticated: boolean;
      user: { allowedWorkspaces: string[]; isAdmin: boolean };
    };
    expect(me.authenticated).toBe(true);
    expect(me.user.allowedWorkspaces).toEqual(['angel', 'family']);
    expect(me.user.isAdmin).toBe(false);

    // Angel is strictly blocked from personal workspace reads & writes
    expect((await fetch(`${baseUrl}/api/councils?workspace=personal`, { headers: { Cookie: sessionCookie } })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/councils/CI-PERSONAL-ONLY`, { headers: { Cookie: sessionCookie } })).status).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/councils/CI-PERSONAL-ONLY/steer`, {
          method: 'POST',
          headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'unauthorized steer' }),
        })
      ).status,
    ).toBe(403);

    // Cross-origin CSRF on cookie-authenticated write is blocked
    const csrfRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'CI-CSRF-BLOCKED',
        workspaceId: 'angel',
        title: 'CSRF Attempt',
        problem: 'Should be rejected.',
        chairSeatId: 'hub-chair',
        seats: baseSeat,
      }),
    });
    expect(csrfRes.status).toBe(403);

    // Empty workspaceId on POST /api/councils returns 400 cleanly instead of hanging
    const emptyWsRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'CI-EMPTY-WS',
        workspaceId: '',
        title: 'Empty WS',
        problem: 'Must reject empty workspaceId.',
        chairSeatId: 'hub-chair',
        seats: baseSeat,
      }),
    });
    expect(emptyWsRes.status).toBe(400);

    // Same-origin Angel council creation succeeds
    const angelCreate = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'CI-ANGEL-ROOM',
        workspaceId: 'angel',
        title: 'Angel Vacation',
        problem: 'Compare 3 spots.',
        chairSeatId: 'hub-chair',
        seats: baseSeat,
      }),
    });
    expect(angelCreate.status).toBe(201);

    // Listing without ?workspace returns only Angel's permitted workspaces
    const listAll = (await (await fetch(`${baseUrl}/api/councils`, { headers: { Cookie: sessionCookie } })).json()) as {
      councils: Array<{ id: string }>;
    };
    expect(listAll.councils.map((c) => c.id)).toEqual(['CI-ANGEL-ROOM']);

    // Non-admin user cannot inject path-traversal or malformed council IDs
    const badId = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: '../tokens',
        workspaceId: 'angel',
        title: 'Bad ID',
        problem: 'Should be rejected.',
        chairSeatId: 'hub-chair',
        seats: baseSeat,
      }),
    });
    expect(badId.status).toBe(400);

    // Non-admin Google user MUST NOT mint persistent seat tokens or MCP OAuth tokens
    const blockedMint = await fetch(`${baseUrl}/api/councils/CI-ANGEL-ROOM/tokens`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ seatId: 'rogue-seat', vendor: 'anthropic', scopes: ['council:owner'] }),
    });
    expect(blockedMint.status).toBe(403);

    const reg = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'AngelClient', redirect_uris: ['https://example.com/cb'] }),
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    const blockedOAuth = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id,
        redirect_uri: 'https://example.com/cb',
        seat_id: 'angel-seat',
        workspace_id: 'angel',
      }),
    });
    expect(blockedOAuth.status).toBe(403);

    // Non-admin user cannot finalize shared 'family' drafts
    const famSeed = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { Authorization: 'Bearer owner-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'CI-FAMILY-SHARED',
        workspaceId: 'family',
        title: 'Shared Family Decision',
        problem: 'Admin-only final acceptance test.',
        chairSeatId: 'hub-chair',
        seats: baseSeat,
      }),
    });
    expect(famSeed.status).toBe(201);
    const blockedFamilyAccept = await fetch(`${baseUrl}/api/councils/CI-FAMILY-SHARED/accept`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftHash: 'sha256:nonexistent' }),
    });
    expect(blockedFamilyAccept.status).toBe(403);

    // Logout clears session
    await fetch(`${baseUrl}/auth/logout`, { method: 'POST', headers: { Cookie: sessionCookie } });
    expect(((await (await fetch(`${baseUrl}/auth/me`, { headers: { Cookie: sessionCookie } })).json()) as { authenticated: boolean }).authenticated).toBe(false);
  });

  it('does not bypass explicit userWorkspaces allowlist with hardcoded emails and enforces live revocation on existing sessions', async () => {
    let email = 'owner@example.com';
    const customFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
        return new Response(JSON.stringify({ email, email_verified: true, name: 'Test User' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    const scopedHub = createHubApp({
      ownerAdminKey: 'owner-secret',
      publicBaseUrl: 'http://localhost',
      googleAuth: {
        clientId: 'cid',
        clientSecret: 'csec',
        userWorkspaces: { 'only-angel@example.com': ['angel'] },
        fetchImpl: customFetch,
      },
    });
    await new Promise<void>((resolve) => scopedHub.server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(scopedHub.server.address() as AddressInfo).port}`;
    try {
      // Hardcoded default email must be rejected when explicit userWorkspaces is provided
      const start1 = await fetch(`${url}/auth/google/start`, { redirect: 'manual' });
      const state1 = new URL(start1.headers.get('location')!).searchParams.get('state')!;
      const cookie1 = start1.headers.get('set-cookie')!.split(';')[0];
      const cb1 = await fetch(`${url}/auth/google/callback?code=abc&state=${state1}`, { headers: { Cookie: cookie1 }, redirect: 'manual' });
      expect(cb1.status).toBe(403);

      // Existing session with broader stored workspaces is narrowed to live allowlist (and revoked if removed)
      email = 'only-angel@example.com';
      const start2 = await fetch(`${url}/auth/google/start`, { redirect: 'manual' });
      const state2 = new URL(start2.headers.get('location')!).searchParams.get('state')!;
      const cookie2 = start2.headers.get('set-cookie')!.split(';')[0];
      const cb2 = await fetch(`${url}/auth/google/callback?code=abc&state=${state2}`, { headers: { Cookie: cookie2 }, redirect: 'manual' });
      expect(cb2.status).toBe(302);
      const sessCookie = cb2.headers.getSetCookie().find((c) => c.startsWith('ci_session='))!.split(';')[0];
      const decoded = decodeURIComponent(sessCookie.slice('ci_session='.length));
      const sessId = decoded.slice(0, decoded.lastIndexOf('.'));
      // Simulate stale stored session that previously had personal + angel
      await scopedHub.store.saveUserSession({
        id: sessId,
        email: 'only-angel@example.com',
        name: 'Test User',
        picture: null,
        allowedWorkspaces: ['personal', 'angel'],
        isAdmin: true,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        createdAt: new Date().toISOString(),
      });
      const meRes = (await (await fetch(`${url}/auth/me`, { headers: { Cookie: sessCookie } })).json()) as {
        authenticated: boolean;
        user: { allowedWorkspaces: string[]; isAdmin: boolean };
      };
      expect(meRes.authenticated).toBe(true);
      expect(meRes.user.allowedWorkspaces).toEqual(['angel']);
      expect(meRes.user.isAdmin).toBe(false);

      // Non-local Hub without explicit COUNCIL_OWNER_KEY must reject default 'dev-owner-key'
      const prodHub = createHubApp({ publicBaseUrl: 'https://councilit.ai' });
      await new Promise<void>((resolve) => prodHub.server.listen(0, '127.0.0.1', () => resolve()));
      try {
        const prodUrl = `http://127.0.0.1:${(prodHub.server.address() as AddressInfo).port}`;
        const rejectedDefaultKey = await fetch(`${prodUrl}/api/councils`, {
          headers: { Authorization: 'Bearer dev-owner-key' },
        });
        expect(rejectedDefaultKey.status).toBe(401);
      } finally {
        await prodHub.close();
      }
    } finally {
      await scopedHub.close();
    }
  });
});
