import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeBlindRound, proposeDraft, submitContribution, type Council } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('Admin Access Control & Multiplayer Human Rooms', () => {
  let hub: HubInstance;
  let baseUrl: string;
  let mockProfile = { email: 'jeff@example.com', name: 'Jeff' };
  const revokedIds: string[] = [];

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (url.includes('openidconnect.googleapis.com/v1/userinfo')) return new Response(JSON.stringify({ ...mockProfile, email_verified: true }), { status: 200 });
    return new Response('not found', { status: 404 });
  };

  const signIn = async (email: string, name: string) => {
    mockProfile = { email, name };
    const start = await fetch(`${baseUrl}/auth/google/start`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await fetch(`${baseUrl}/auth/google/callback?code=c&state=${state}`, { headers: { Cookie: start.headers.get('set-cookie')!.split(';')[0] }, redirect: 'manual' });
    return { status: cb.status, cookie: cb.headers.getSetCookie().find((c) => c.startsWith('ci_session='))?.split(';')[0] ?? '' };
  };
  const req = (method: string, path: string, cookie: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, { method, headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });

  beforeAll(async () => {
    hub = createHubApp({
      ownerAdminKey: 'owner-secret', publicBaseUrl: 'http://localhost',
      googleAuth: {
        clientId: 'cid', clientSecret: 'csec', fetchImpl: mockFetch,
        userWorkspaces: { 'jeff@example.com': { workspaces: ['personal', 'family', 'triatomic'], isAdmin: true }, 'angel@example.com': ['angel', 'family'] },
        onSessionRevoked: (id) => revokedIds.push(id),
      },
    });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await hub.close(); });

  it('enforces admin-only user CRUD, immediate session revocation on downgrade/removal, and self-lockout protection', async () => {
    const jeff = await signIn('jeff@example.com', 'Jeff');
    const angel = await signIn('angel@example.com', 'Angel');
    expect([jeff.status, angel.status]).toEqual([302, 302]);

    // Non-admin 403 & admin self-lockout / self-demotion 400
    expect((await req('GET', '/api/admin/users', angel.cookie)).status).toBe(403);
    expect((await req('POST', '/api/admin/users', angel.cookie, { email: 'x@example.com', allowedWorkspaces: ['family'] })).status).toBe(403);
    expect((await req('DELETE', '/api/admin/users/angel@example.com', angel.cookie)).status).toBe(403);
    expect((await req('DELETE', '/api/admin/users/jeff@example.com', jeff.cookie)).status).toBe(400);
    expect((await req('POST', '/api/admin/users', jeff.cookie, { email: 'jeff@example.com', allowedWorkspaces: ['personal'], isAdmin: false })).status).toBe(400);

    // Invite DB user within admin's own workspaces -> merged GET shows db + env, new user signs in via OAuth
    expect((await req('POST', '/api/admin/users', jeff.cookie, { email: 'Guest@Example.com', displayName: 'Guest', allowedWorkspaces: ['family', 'triatomic'], isAdmin: false })).status).toBe(200);
    const { users } = (await (await req('GET', '/api/admin/users', jeff.cookie)).json()) as { users: Array<{ email: string; source: string; allowedWorkspaces: string[] }> };
    expect(users.find((u) => u.email === 'guest@example.com')).toMatchObject({ source: 'db', allowedWorkspaces: ['family', 'triatomic'] });
    expect(users.find((u) => u.email === 'angel@example.com')).toMatchObject({ source: 'env' });

    const guest = await signIn('guest@example.com', 'Guest');
    expect(guest.status).toBe(302);
    expect((await req('GET', '/api/councils?workspace=triatomic', guest.cookie)).status).toBe(200);

    // Downgrade narrows workspaces & immediately revokes active session
    const prevRevoked = revokedIds.length;
    const downgrade = await req('POST', '/api/admin/users', jeff.cookie, { email: 'guest@example.com', displayName: 'Guest', allowedWorkspaces: ['family'], isAdmin: false });
    expect(((await downgrade.json()) as { revokedSessions: number }).revokedSessions).toBe(1);
    expect(revokedIds.length).toBe(prevRevoked + 1);
    expect(((await (await req('GET', '/auth/me', guest.cookie)).json()) as { authenticated: boolean }).authenticated).toBe(false);

    // Delete DB user; Google admin cannot grant/revoke inaccessible 'angel' workspace, while owner key can
    expect((await req('DELETE', '/api/admin/users/guest@example.com', jeff.cookie)).status).toBe(200);
    expect((await signIn('guest@example.com', 'Guest')).status).toBe(403);
    expect((await req('POST', '/api/admin/users', jeff.cookie, { email: 'alt@example.com', allowedWorkspaces: ['angel'], isAdmin: false })).status).toBe(403);
    expect((await req('DELETE', '/api/admin/users/angel@example.com', jeff.cookie)).status).toBe(403);
    const ownerAuth = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };
    const revokeAngel = await fetch(`${baseUrl}/api/admin/users/angel@example.com`, { method: 'DELETE', headers: ownerAuth });
    expect(((await revokeAngel.json()) as { revokedSessions: number }).revokedSessions).toBe(1);
    expect(((await (await req('GET', '/auth/me', angel.cookie)).json()) as { authenticated: boolean }).authenticated).toBe(false);
    expect((await signIn('angel@example.com', 'Angel')).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/admin/users`, { method: 'POST', headers: ownerAuth, body: JSON.stringify({ email: 'angel@example.com', displayName: 'Angel', allowedWorkspaces: ['angel', 'family'], isAdmin: false }) })).status).toBe(200);
  });

  it('attributes steers/accepts per human and preserves independent multiplayer blind votes in a family council', async () => {
    const jeff = await signIn('jeff@example.com', 'Jeff');
    const angel = await signIn('angel@example.com', 'Angel');
    expect((await req('POST', '/api/councils', jeff.cookie, {
      id: 'CI-FAM-MP', workspaceId: 'family', title: 'Family Kitchen Remodel', problem: 'Pick the best island layout.', chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
        { seatId: 'seat-a', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer' },
        { seatId: 'seat-b', displayName: 'GPT', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
      ],
    })).status).toBe(201);

    expect((await req('POST', '/api/councils/CI-FAM-MP/steer', jeff.cookie, { message: 'Keep budget under $25k' })).status).toBe(200);
    const angelSteer = await req('POST', '/api/councils/CI-FAM-MP/steer', angel.cookie, { message: 'Add seating for four' });
    const steers = ((await angelSteer.json()) as { council: Council }).council.contributions.filter((c) => c.kind === 'owner_steer');
    expect(steers.map((s) => ({ seatId: s.seatId, actorName: s.actorName }))).toEqual([
      { seatId: 'jeff@example.com', actorName: 'Jeff' }, { seatId: 'angel@example.com', actorName: 'Angel' },
    ]);

    const live = (await hub.store.getCouncil('CI-FAM-MP'))!;
    submitContribution(live, { seatId: 'seat-a', expectedBriefRevision: live.briefRevision, kind: 'proposal', summary: 'Layout A', body: 'Option A' });
    submitContribution(live, { seatId: 'seat-b', expectedBriefRevision: live.briefRevision, kind: 'proposal', summary: 'Layout B', body: 'Option B' });
    if (live.status === 'round1_blind') closeBlindRound(live);
    const draft = proposeDraft(live, { chairSeatId: 'chair', expectedBriefRevision: live.briefRevision, markdown: '# Final Layout', whatCouldChange: 'Plumbing quote', versionNote: 'v1' });
    await hub.store.saveCouncil(live);

    expect((await req('POST', '/api/councils/CI-FAM-MP/blind-vote', jeff.cookie, { winningSeatId: 'seat-a' })).status).toBe(200);
    const vote2 = await req('POST', '/api/councils/CI-FAM-MP/blind-vote', angel.cookie, { winningSeatId: 'seat-b' });
    expect(((await vote2.json()) as { council: Council }).council.evaluations.map((e) => ({ seatId: e.seatId, evaluatorId: e.evaluatorId, evaluatorName: e.evaluatorName }))).toEqual([
      { seatId: 'seat-a', evaluatorId: 'jeff@example.com', evaluatorName: 'Jeff' },
      { seatId: 'seat-b', evaluatorId: 'angel@example.com', evaluatorName: 'Angel' },
    ]);

    const revote = await req('POST', '/api/councils/CI-FAM-MP/blind-vote', angel.cookie, { winningSeatId: 'seat-a' });
    const afterRevote = ((await revote.json()) as { council: Council }).council;
    expect(afterRevote.evaluations).toHaveLength(2);
    expect([afterRevote.seatMetrics['seat-a'].blindWinner, afterRevote.seatMetrics['seat-b'].blindWinner]).toEqual([true, false]);

    const acc = await req('POST', '/api/councils/CI-FAM-MP/accept', jeff.cookie, { draftHash: draft.draftHash });
    expect(((await acc.json()) as { council: Council }).council.accepted?.ownerName).toBe('Jeff');

    // Owner cannot self-grant angel (via /users or /workspaces); DB-invited users cannot be granted global admin
    expect((await req('POST', '/api/admin/users', jeff.cookie, { email: 'jeff@example.com', allowedWorkspaces: ['personal', 'angel'], isAdmin: true })).status).toBe(403);
    expect((await req('POST', '/api/admin/workspaces', jeff.cookie, { id: 'angel' })).status).toBe(409);
    expect((await req('POST', '/api/admin/users', jeff.cookie, { email: 'scoped@example.com', allowedWorkspaces: ['family'], isAdmin: true })).status).toBe(400);

    // Existing private workspace with resources cannot be claimed via POST /api/admin/workspaces
    await hub.store.createProject({
      id: 'prj_private_ws', workspaceId: 'private_ws', name: 'Secret', description: '', color: 'stone', icon: 'folder',
      defaultContext: '', defaultConstraints: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    expect((await req('POST', '/api/admin/workspaces', jeff.cookie, { id: 'private_ws' })).status).toBe(409);

    // Owner can create a brand-new dynamic workspace slug atomically (concurrent duplicate returns 409) and convene a council in it
    const [createWs1, createWs2] = await Promise.all([
      req('POST', '/api/admin/workspaces', jeff.cookie, { id: 'engineering', displayName: 'Engineering' }),
      req('POST', '/api/admin/workspaces', jeff.cookie, { id: 'engineering', displayName: 'Engineering' }),
    ]);
    expect([createWs1.status, createWs2.status].sort()).toEqual([201, 409]);
    const engCouncil = await req('POST', '/api/councils', jeff.cookie, {
      id: 'CI-ENG-1', workspaceId: 'engineering', title: 'Eng Architecture', problem: 'Compare two queues.', chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', modelId: 'm', wakeMode: 'manual', role: 'chair', leaseSeconds: 300 },
        { seatId: 'seat-a', displayName: 'Claude', vendor: 'anthropic', modelId: 'm', wakeMode: 'manual', role: 'proposer', leaseSeconds: 300 },
      ],
    });
    expect(engCouncil.status).toBe(201);
    expect(((await engCouncil.json()) as { council: Council }).council.workspaceId).toBe('engineering');

    // Generic per-workspace finalizeWorkspaces capability: non-admin can finalize/rubric-judge in granted workspace, blocked in others, and narrowing revokes sessions
    expect((await req('POST', '/api/admin/users', jeff.cookie, { email: 'lead@example.com', displayName: 'Lead', allowedWorkspaces: ['engineering', 'family'], finalizeWorkspaces: ['personal'], isAdmin: false })).status).toBe(400);
    const grantLead = await req('POST', '/api/admin/users', jeff.cookie, { email: 'lead@example.com', displayName: 'Lead', allowedWorkspaces: ['engineering', 'family'], finalizeWorkspaces: ['engineering'], isAdmin: false });
    expect(grantLead.status).toBe(200);
    expect(((await grantLead.json()) as { user: { finalizeWorkspaces: string[] } }).user.finalizeWorkspaces).toEqual(['engineering']);
    const lead = await signIn('lead@example.com', 'Lead');
    expect(lead.status).toBe(302);
    expect((await req('POST', '/api/councils/CI-FAM-MP/rubric-judge', lead.cookie, { allowPaidCloudSeats: true })).status).toBe(403);
    const engLive = (await hub.store.getCouncil('CI-ENG-1'))!;
    submitContribution(engLive, { seatId: 'seat-a', expectedBriefRevision: engLive.briefRevision, kind: 'proposal', summary: 'Queue A', body: 'Use Postgres queue.' });
    if (engLive.status === 'round1_blind') closeBlindRound(engLive);
    const engDraft = proposeDraft(engLive, { chairSeatId: 'chair', expectedBriefRevision: engLive.briefRevision, markdown: '# Queue Pick', whatCouldChange: 'Benchmarks', versionNote: 'v1' });
    await hub.store.saveCouncil(engLive);
    expect((await req('POST', '/api/councils/CI-ENG-1/accept', lead.cookie, { draftHash: engDraft.draftHash })).status).toBe(200);
    expect((await req('POST', '/api/councils/CI-ENG-1/rubric-judge', lead.cookie, {})).status).toBe(400);
    const narrowFin = await req('POST', '/api/admin/users', jeff.cookie, { email: 'lead@example.com', displayName: 'Lead', allowedWorkspaces: ['engineering', 'family'], finalizeWorkspaces: [], isAdmin: false });
    expect(((await narrowFin.json()) as { revokedSessions: number }).revokedSessions).toBe(1);
    expect(((await (await req('GET', '/auth/me', lead.cookie)).json()) as { authenticated: boolean }).authenticated).toBe(false);

    // Regression: stale isAdmin=true on a non-owner DB row must NOT grant finalizeWorkspaces even if finalizeWorkspaces was populated
    await hub.store.upsertUserAccess({
      email: 'stale-admin@example.com', displayName: 'Stale', allowedWorkspaces: ['engineering', 'family'], finalizeWorkspaces: ['engineering'], isAdmin: true,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    expect(await hub.auth.resolveUserAccess('stale-admin@example.com')).toEqual({
      allowedWorkspaces: ['engineering', 'family'], finalizeWorkspaces: [], isAdmin: false,
    });
  });
});
