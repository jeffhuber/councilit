import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil, type Council, type CouncilStatus, type DecisionImpactRecord, type WorkspaceId } from '@councilit/shared';
import type { BetaFunnelSnapshot } from '../src/funnel.js';
import { createHubApp, type HubInstance } from '../src/server.js';

const SESSION_SECRET = 'm16-3a-impact-secret';
const signCookie = (id: string) => `ci_session=${id}.${createHmac('sha256', SESSION_SECRET).update(id).digest('base64url')}`;

function makeCouncil(id: string, workspaceId: WorkspaceId, status: CouncilStatus, title = `Council ${id}`): Council {
  const c = createCouncil({
    id, workspaceId, title, problem: `Evaluate decision for ${id}`, chairSeatId: 'chair',
    seats: [{ seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' }],
  });
  c.status = status;
  return c;
}

describe('M16.3a — Decision Impact API & Beta Funnel Metric', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('records impact on accepted/killed councils, enforces validation/auth/status guards, and aggregates content-free funnel metrics', async () => {
    hub = createHubApp({
      ownerAdminKey: 'owner-impact-key', publicBaseUrl: 'http://127.0.0.1:0',
      googleAuth: {
        clientId: 'cid', clientSecret: 'csec', sessionSecret: SESSION_SECRET, signupMode: 'invite_only',
        userWorkspaces: { 'owner@example.com': { workspaces: ['personal'], isAdmin: true } },
      },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 60_000).toISOString();

    await hub.store.upsertUserAccess({
      email: 'alice.private@example.com', displayName: 'Alice SecretName', allowedWorkspaces: ['u_alice'],
      finalizeWorkspaces: ['u_alice'], isAdmin: false, createdAt: nowIso, updatedAt: nowIso,
    });
    await hub.store.upsertUserAccess({
      email: 'viewer@example.com', displayName: 'Viewer', allowedWorkspaces: ['u_alice'],
      finalizeWorkspaces: [], isAdmin: false, createdAt: nowIso, updatedAt: nowIso,
    });
    await hub.store.upsertUserAccess({
      email: 'other@example.com', displayName: 'Other', allowedWorkspaces: ['u_other'],
      finalizeWorkspaces: ['u_other'], isAdmin: false, createdAt: nowIso, updatedAt: nowIso,
    });
    await hub.store.upsertUserQuota({
      email: 'alice.private@example.com', workspaceId: 'u_alice', inviteId: 'inv_1',
      maxCouncils: 20, creditCapUsd: 20, perCouncilCapUsd: 2, councilsUsed: 3, spendUsd: 0.5, createdAt: nowIso, updatedAt: nowIso,
    });
    await hub.store.saveUserSession({
      id: 'sess-alice', email: 'alice.private@example.com', name: 'Alice SecretName', picture: null,
      allowedWorkspaces: ['u_alice'], finalizeWorkspaces: ['u_alice'], isAdmin: false, authMethod: 'google', expiresAt: expIso, createdAt: nowIso,
    });
    await hub.store.saveUserSession({
      id: 'sess-viewer', email: 'viewer@example.com', name: 'Viewer', picture: null,
      allowedWorkspaces: ['u_alice'], finalizeWorkspaces: [], isAdmin: false, authMethod: 'google', expiresAt: expIso, createdAt: nowIso,
    });
    await hub.store.saveUserSession({
      id: 'sess-other', email: 'other@example.com', name: 'Other', picture: null,
      allowedWorkspaces: ['u_other'], finalizeWorkspaces: ['u_other'], isAdmin: false, authMethod: 'google', expiresAt: expIso, createdAt: nowIso,
    });

    await hub.store.createCouncilIfAbsent(makeCouncil('c-acc', 'u_alice', 'accepted', 'TOP_SECRET_DEAL_TITLE'));
    await hub.store.createCouncilIfAbsent(makeCouncil('c-kill', 'u_alice', 'killed'));
    await hub.store.createCouncilIfAbsent(makeCouncil('c-conf', 'u_alice', 'accepted'));
    await hub.store.createCouncilIfAbsent(makeCouncil('c-blind', 'u_alice', 'round1_blind'));
    await hub.store.createCouncilIfAbsent(makeCouncil('c-int', 'personal', 'accepted', 'OWNER_INTERNAL_ONLY'));

    const postImpact = (id: string, impact: unknown, headers: Record<string, string>) =>
      fetch(`${base}/api/councils/${id}/decision-impact`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ impact }),
      });

    // Empty funnel starts with null influencedRatePct
    const initialFunnel = (await (await fetch(`${base}/api/admin/funnel`, { headers: { Authorization: 'Bearer owner-impact-key' } })).json()) as { funnel: BetaFunnelSnapshot };
    expect(initialFunnel.funnel.external.decisionImpact).toEqual({
      totalRated: 0, changed: 0, refined: 0, confirmed: 0, noImpact: 0, influencedRatePct: null,
    });

    // 400 invalid impact
    const badRes = await postImpact('c-acc', 'bogus', { Cookie: signCookie('sess-alice') });
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toEqual({ error: 'invalid_decision_impact' });

    // 403 unauthorized workspace & non-finalize member
    expect((await postImpact('c-acc', 'changed', { Cookie: signCookie('sess-other') })).status).toBe(403);
    expect((await postImpact('c-acc', 'changed', { Cookie: signCookie('sess-viewer') })).status).toBe(403);

    // 409 on round1_blind
    expect((await postImpact('c-blind', 'changed', { Cookie: signCookie('sess-alice') })).status).toBe(409);

    // Valid recording on accepted, killed, and internal councils
    const accRes = await postImpact('c-acc', 'changed', { Cookie: signCookie('sess-alice') });
    expect(accRes.status).toBe(200);
    const accBody = (await accRes.json()) as { council: Council; decisionImpact: DecisionImpactRecord };
    expect(accBody.decisionImpact).toMatchObject({ impact: 'changed', actorId: 'alice.private@example.com', actorName: 'Alice SecretName' });
    expect(accBody.council.decisionImpact).toEqual(accBody.decisionImpact);

    const killRes = await postImpact('c-kill', 'refined', { Cookie: signCookie('sess-alice') });
    expect(killRes.status).toBe(200);
    expect(((await killRes.json()) as { decisionImpact: DecisionImpactRecord }).decisionImpact.impact).toBe('refined');

    expect((await postImpact('c-conf', 'confirmed', { Cookie: signCookie('sess-alice') })).status).toBe(200);
    expect((await postImpact('c-int', 'no_impact', { Authorization: 'Bearer owner-impact-key' })).status).toBe(200);

    // Funnel aggregates external ratings only (2 of 3 changed/refined = 66.7%) and leaks zero PII
    const funnelRes = await fetch(`${base}/api/admin/funnel`, { headers: { Authorization: 'Bearer owner-impact-key' } });
    expect(funnelRes.status).toBe(200);
    const raw = await funnelRes.text();
    for (const secret of ['alice.private@example.com', 'Alice SecretName', 'TOP_SECRET_DEAL_TITLE', 'OWNER_INTERNAL_ONLY']) {
      expect(raw).not.toContain(secret);
    }
    const parsed = JSON.parse(raw) as { funnel: BetaFunnelSnapshot };
    expect(parsed.funnel.external.decisionImpact).toEqual({
      totalRated: 3, changed: 1, refined: 1, confirmed: 1, noImpact: 0, influencedRatePct: 66.7,
    });
  });
});
