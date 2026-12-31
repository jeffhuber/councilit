import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('M11.2b — Revocable Beta Invites & Auto-Provisioned Isolated Workspaces', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('provisions isolated u_* workspaces via Google/Magic Link invites, blocks revoked re-registration, and protects first-run bootstrap', async () => {
    let mockProfile = { email: 'newuser1@example.com', name: 'New User 1' };
    const sentMagic: Array<{ to: string; token: string }> = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (url.includes('openidconnect.googleapis.com/v1/userinfo')) return new Response(JSON.stringify({ ...mockProfile, email_verified: true }), { status: 200 });
      return new Response('not found', { status: 404 });
    };

    // Unbootstrapped hub blocks open_beta signup fail-closed until owner bootstrap finishes
    const unboot = createHubApp({
      ownerAdminKey: 'boot-secret', publicBaseUrl: 'http://127.0.0.1:0',
      googleAuth: { clientId: 'cid', clientSecret: 'csec', fetchImpl: mockFetch, signupMode: 'open_beta', userWorkspaces: {} },
    });
    expect(await unboot.auth.needsBootstrap()).toBe(true);
    expect(await unboot.auth.canProvisionNewUser()).toBe(false);
    expect(await unboot.auth.provisionNewUserIfAllowed('early@example.com', 'Early')).toBeNull();
    await unboot.close();

    hub = createHubApp({
      ownerAdminKey: 'owner-secret-inv', publicBaseUrl: 'http://127.0.0.1:0',
      googleAuth: {
        clientId: 'cid', clientSecret: 'csec', sessionSecret: 'inv-sess-sec', fetchImpl: mockFetch, signupMode: 'invite_only',
        userWorkspaces: { 'owner@example.com': ['personal'] },
      },
      magicAuth: { magicLinkSender: async (p) => { sentMagic.push({ to: p.to, token: p.token }); } },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const adminHdr = { Authorization: 'Bearer owner-secret-inv', 'Content-Type': 'application/json' };

    const googleLogin = async (email: string, name: string, invite?: string) => {
      mockProfile = { email, name };
      const start = await fetch(`${base}/auth/google/start${invite ? `?invite=${encodeURIComponent(invite)}` : ''}`, { redirect: 'manual' });
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
      const cb = await fetch(`${base}/auth/google/callback?code=ok&state=${state}`, {
        headers: { Cookie: start.headers.get('set-cookie')!.split(';')[0] }, redirect: 'manual',
      });
      const cookie = cb.headers.getSetCookie().find((c) => c.startsWith('ci_session='))?.split(';')[0] ?? '';
      return { status: cb.status, cookie };
    };

    expect((await googleLogin('stranger@example.com', 'Stranger')).status).toBe(403);

    const mk = await fetch(`${base}/api/admin/invites`, { method: 'POST', headers: adminHdr, body: JSON.stringify({ label: 'Beta Wave 1', maxUses: 2 }) });
    expect(mk.status).toBe(201);
    const created = (await mk.json()) as { invite: { id: string; maxCouncils: number; creditCapUsd: number; perCouncilCapUsd: number }; code: string; joinUrl: string };
    expect(created.invite).toMatchObject({ maxCouncils: 20, creditCapUsd: 20, perCouncilCapUsd: 2 });
    expect(created.joinUrl).toContain(`/join/${encodeURIComponent(created.code)}`);
    const joinRes = await fetch(`${base}/join/${encodeURIComponent(created.code)}`);
    expect(joinRes.status).toBe(200);
    const joinHtml = await joinRes.text();
    expect(joinHtml).toContain(`/auth/google/start?invite=${encodeURIComponent(created.code)}`);
    expect(joinHtml).toContain('action="/auth/magic/request"');
    expect((await fetch(`${base}/join/ci_inv_invalid_code_0000000000`)).status).toBe(404);

    // User 1 via Google -> isolated workspace + quota bound to workspace; unmetered Whisper transcription blocked
    const u1 = await googleLogin('newuser1@example.com', 'New User 1', created.code);
    expect(u1.status).toBe(302);
    expect((await fetch(`${base}/api/attachments/transcribe-audio`, { method: 'POST', headers: { Cookie: u1.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ mimeType: 'audio/ogg', contentBase64: 'AAAA' }) })).status).toBe(403);
    const me1 = (await (await fetch(`${base}/auth/me`, { headers: { Cookie: u1.cookie } })).json()) as {
      authenticated: boolean; user: { allowedWorkspaces: string[]; finalizeWorkspaces: string[]; isAdmin: boolean }; quota: { workspaceId: string; maxCouncils: number; creditCapUsd: number; perCouncilCapUsd: number };
    };
    expect(me1.user.isAdmin).toBe(false);
    expect(me1.user.allowedWorkspaces[0]).toMatch(/^u_[a-f0-9]{12}$/);
    expect(me1.quota).toMatchObject({ workspaceId: me1.user.allowedWorkspaces[0], maxCouncils: 20, creditCapUsd: 20, perCouncilCapUsd: 2 });

    // Returning user does not consume a second invite use
    expect((await googleLogin('newuser1@example.com', 'New User 1', created.code)).status).toBe(302);
    expect(((await (await fetch(`${base}/api/invites/preview?code=${encodeURIComponent(created.code)}`)).json()) as { remainingUses: number }).remainingUses).toBe(1);

    // User 2 via Magic Link (form-encoded HTML flow) -> distinct isolated workspace
    const magicFormRes = await fetch(`${base}/auth/magic/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
      body: new URLSearchParams({ email: 'newuser2@example.com', inviteCode: created.code }),
    });
    expect(magicFormRes.status).toBe(200);
    expect(await magicFormRes.text()).toContain('Check your email');
    expect(sentMagic).toHaveLength(1);
    const verM = await fetch(`${base}/auth/magic/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ token: sentMagic[0].token }) });
    expect(verM.status).toBe(200);
    const verBody = (await verM.json()) as { user: { allowedWorkspaces: string[]; isAdmin: boolean } };
    expect(verBody.user.allowedWorkspaces[0]).not.toBe(me1.user.allowedWorkspaces[0]);

    // Exhausted invite rejects User 3
    expect((await googleLogin('newuser3@example.com', 'New User 3', created.code)).status).toBe(403);

    // Signed-in Hub owner revokes User 1 -> revoked beta user CANNOT re-register; non-quota revoked user also tombstoned
    await hub.store.saveUserSession({
      id: 'sess-owner', email: 'owner@example.com', name: 'Owner', picture: null,
      allowedWorkspaces: ['personal'], finalizeWorkspaces: ['personal'], isAdmin: true, authMethod: 'google',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: new Date().toISOString(),
    });
    const ownerCookie = `ci_session=sess-owner.${createHmac('sha256', 'inv-sess-sec').update('sess-owner').digest('base64url')}`;
    expect((await fetch(`${base}/api/admin/users`, { method: 'POST', headers: adminHdr, body: JSON.stringify({ email: 'guest-db@example.com', allowedWorkspaces: ['personal'], isAdmin: false }) })).status).toBe(200);
    expect((await fetch(`${base}/api/admin/users/guest-db@example.com`, { method: 'DELETE', headers: { Cookie: ownerCookie } })).status).toBe(200);
    expect((await fetch(`${base}/api/admin/users/newuser1@example.com`, { method: 'DELETE', headers: { Cookie: ownerCookie } })).status).toBe(200);
    const freshInv = (await (await fetch(`${base}/api/admin/invites`, { method: 'POST', headers: adminHdr, body: JSON.stringify({ label: 'Wave 2', maxUses: 5 }) })).json()) as { code: string };
    expect((await googleLogin('newuser1@example.com', 'New User 1', freshInv.code)).status).toBe(403);
    expect((await googleLogin('guest-db@example.com', 'Guest DB', freshInv.code)).status).toBe(403);
  });
});
