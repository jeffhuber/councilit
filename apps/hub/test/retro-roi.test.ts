import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeBlindRound, proposeDraft, submitContribution, type Council, type DecisionRoiSummary, type OutcomeRetro } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('Decision ROI analytics & outcome retro endpoint', () => {
  let hub: HubInstance;
  let baseUrl: string;
  let mockProfile = { email: 'jeff@example.com', name: 'Jeff' };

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
    return cb.headers.getSetCookie().find((c) => c.startsWith('ci_session='))?.split(';')[0] ?? '';
  };

  const postJson = (path: string, body: unknown, cookie?: string) =>
    fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });

  const seats = [
    { seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
    { seatId: 'seat-a', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer' },
    { seatId: 'seat-b', displayName: 'GPT', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
  ];

  beforeAll(async () => {
    hub = createHubApp({
      ownerAdminKey: 'owner-secret', publicBaseUrl: 'http://localhost',
      googleAuth: { clientId: 'cid', clientSecret: 'csec', fetchImpl: mockFetch, userWorkspaces: { 'jeff@example.com': { workspaces: ['personal'], isAdmin: true }, 'angel@example.com': ['angel'] } },
    });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => { await hub.close(); });

  it('enforces auth, workspace ACL, validation, 409 before accept, 200 after accept, and returns roiSummary', async () => {
    const jeff = await signIn('jeff@example.com', 'Jeff');
    const angel = await signIn('angel@example.com', 'Angel');

    expect((await postJson('/api/councils', { id: 'CI-HUB-ROI', workspaceId: 'personal', category: 'strategy', title: 'Pricing Change', problem: 'Should we raise annual tier pricing?', chairSeatId: 'chair', seats }, jeff)).status).toBe(201);
    expect((await postJson('/api/councils/CI-HUB-ROI/retro', { rating: 'held_up' })).status).toBe(401);
    expect((await postJson('/api/councils/CI-NOPE/retro', { rating: 'held_up' }, jeff)).status).toBe(404);
    expect((await postJson('/api/councils/CI-HUB-ROI/retro', { rating: 'held_up' }, angel)).status).toBe(403);
    expect((await postJson('/api/councils/CI-HUB-ROI/retro', { rating: 'invalid' }, jeff)).status).toBe(400);
    expect((await postJson('/api/councils/CI-HUB-ROI/retro', { rating: 'held_up', notes: 123 }, jeff)).status).toBe(400);
    expect((await postJson('/api/councils/CI-HUB-ROI/retro', { rating: 'held_up', notes: 'a'.repeat(501) }, jeff)).status).toBe(400);
    expect((await postJson('/api/councils/CI-HUB-ROI/retro', { rating: 'held_up' }, jeff)).status).toBe(409);

    const live = (await hub.store.getCouncil('CI-HUB-ROI'))!;
    submitContribution(live, { seatId: 'seat-a', expectedBriefRevision: 1, kind: 'proposal', summary: 'A', body: 'Body A', costUsd: 0.4 });
    submitContribution(live, { seatId: 'seat-b', expectedBriefRevision: 1, kind: 'proposal', summary: 'B', body: 'Body B', costUsd: 0.6 });
    if (live.status === 'round1_blind') closeBlindRound(live);
    const draft = proposeDraft(live, { chairSeatId: 'chair', expectedBriefRevision: 1, markdown: '# Raise by 15%', whatCouldChange: 'Churn > 4%', versionNote: 'v1' });
    await hub.store.saveCouncil(live);

    expect((await postJson('/api/councils/CI-HUB-ROI/accept', { draftHash: draft.draftHash }, jeff)).status).toBe(200);

    const retroRes = await postJson('/api/councils/CI-HUB-ROI/retro', { rating: 'held_up', notes: '  Retention stayed flat at 97%  ' }, jeff);
    expect(retroRes.status).toBe(200);
    const retroBody = (await retroRes.json()) as { council: Council; outcomeRetro: OutcomeRetro };
    expect(retroBody.outcomeRetro).toMatchObject({ rating: 'held_up', notes: 'Retention stayed flat at 97%', ratedBy: 'jeff@example.com', ratedByName: 'Jeff' });
    expect(retroBody.council.outcomeRetro).toEqual(retroBody.outcomeRetro);

    const analyticsRes = await fetch(`${baseUrl}/api/analytics?workspace=personal&category=strategy`, { headers: { Cookie: jeff } });
    expect(analyticsRes.status).toBe(200);
    const analytics = (await analyticsRes.json()) as { leaderboard: unknown[]; roiSummary: DecisionRoiSummary; totalCouncils: number };
    expect(analytics.totalCouncils).toBe(1);
    expect(analytics.roiSummary.acceptedCouncils).toBe(1);
    expect(analytics.roiSummary.totalSpendUsd).toBe(1);
    expect(analytics.roiSummary.avgCostPerVerifiedDecisionUsd).toBe(1);
    expect(analytics.roiSummary.retro).toEqual({ totalRated: 1, heldUp: 1, mixed: 0, reversed: 0, heldUpRate: 100 });
  });
});
