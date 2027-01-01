import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptDraft,
  computeCouncilDelta,
  createCouncil,
  proposeDraft,
  recordBlindVote,
  submitContribution,
} from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Milestone 13: Council Value-Add (Council Delta) & Scoped Time-Windowed Leaderboard', () => {
  const hubs: HubInstance[] = [];
  afterEach(async () => { while (hubs.length > 0) await hubs.pop()!.close(); });
  const listen = async (hub: HubInstance) => {
    hubs.push(hub);
    await new Promise<void>((r) => hub.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  };

  it('computes blind-safe CouncilDeltaSummary and ranks participants by rubric + accepted catches', () => {
    const c = createCouncil({
      workspaceId: 'personal',
      title: 'Gate Operator Selection',
      problem: 'Choose the most reliable rain-resistant gate operator.',
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'manual', role: 'chair' },
        { seatId: 'claude-seat', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'manual', role: 'proposer' },
        { seatId: 'openai-seat', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1', wakeMode: 'manual', role: 'proposer' },
      ],
    });
    // Blind Round 1 stays fail-closed (no participant identities leaked)
    expect(computeCouncilDelta(c).verdict).toBe('in_progress');
    expect(computeCouncilDelta(c).participantScores).toEqual([]);

    submitContribution(c, { seatId: 'claude-seat', kind: 'proposal', summary: 'Use FAAC 400', body: 'Hydraulic handles rain.', expectedBriefRevision: 1 });
    submitContribution(c, { seatId: 'openai-seat', kind: 'proposal', summary: 'Use LiftMaster', body: 'Electromechanical arm.', expectedBriefRevision: 1 });
    proposeDraft(c, { chairSeatId: 'hub-chair', expectedBriefRevision: 1, markdown: '# Draft v1\nUse LiftMaster.', whatCouldChange: 'Rain', versionNote: 'v1', dispositions: [], openCritiqueRound: true });
    const d1Hash = c.drafts[0]!.draftHash;
    submitContribution(c, {
      seatId: 'claude-seat',
      kind: 'critique',
      summary: 'Water ingress risk on arm',
      body: 'Electromechanical gearbox corrodes in coastal rain.',
      expectedBriefRevision: 1,
      expectedDraftHash: d1Hash,
      findings: [{ severity: 'P1', summary: 'Gearbox fails in coastal rain', evidence: 'Spec IP44', proposedFix: 'Switch to IP55 hydraulic' }],
    });
    submitContribution(c, {
      seatId: 'openai-seat',
      kind: 'sign_off',
      summary: 'Agree with rain catch',
      body: 'Concur with switching to IP55 hydraulic.',
      expectedBriefRevision: 1,
      expectedDraftHash: d1Hash,
    });
    const fId = c.findings[0]!.id;
    proposeDraft(c, {
      chairSeatId: 'hub-chair',
      expectedBriefRevision: 1,
      expectedDraftHash: d1Hash,
      markdown: '# Draft v2\nUse FAAC 400 hydraulic (IP55).',
      whatCouldChange: 'Budget',
      versionNote: 'v2',
      dispositions: [{ findingId: fId, decision: 'accepted', reason: 'Switched to IP55 hydraulic.' }],
    });
    recordBlindVote(c, 'claude-seat', 'owner');
    acceptDraft(c, 'owner', c.drafts[1]!.draftHash);

    const delta = computeCouncilDelta(c);
    expect(delta.verdict).toBe('material_improvement');
    expect(delta.p0p1Accepted).toBe(1);
    expect(delta.draftRevisions).toBe(2);
    expect(delta.blindWinnerSeatId).toBe('claude-seat');
    expect(delta.topContributorSeatId).toBe('claude-seat');
    expect(delta.highlights.some((h) => h.includes('Gearbox fails in coastal rain'))).toBe(true);
    expect(computeCouncilDelta(c, { includePeerSummaries: false }).highlights.some((h) => h.includes('Gearbox fails'))).toBe(false);
    expect(delta.participantScores[0]!.seatId).toBe('claude-seat');
  });

  it('filters GET /api/analytics by 7d/30d/all window and me/workspace/global (opt-in anonymized) scope and returns councilDelta on GET /api/councils/:id', async () => {
    const store = new MemoryCouncilStore();
    const hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', store });
    const base = await listen(hub);
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };

    const makeAccepted = (workspaceId: string, title: string, daysAgo: number, seatId: string) => {
      const ts = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
      const c = createCouncil(
        {
          workspaceId,
          title,
          problem: 'Evaluate architecture options.',
          chairSeatId: 'chair-1',
          seats: [
            { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'manual', role: 'chair' },
            { seatId, displayName: 'Proposer', vendor: 'openai', modelId: 'gpt-4.1', wakeMode: 'manual', role: 'proposer' },
          ],
        },
        ts,
      );
      submitContribution(c, { seatId, kind: 'proposal', summary: 'Pick A', body: 'Reason A', expectedBriefRevision: 1 }, ts);
      proposeDraft(c, { chairSeatId: 'chair-1', expectedBriefRevision: 1, markdown: '# Rec\nPick A', whatCouldChange: 'Cost', versionNote: 'v1', dispositions: [] }, ts);
      acceptDraft(c, 'owner', c.drafts[0]!.draftHash, ts);
      return c;
    };

    const recentPersonal = makeAccepted('personal', 'Recent Personal', 2, 'secret-personal-seat');
    const oldPersonal = makeAccepted('personal', 'Old Personal', 45, 'secret-personal-seat');
    const recentWork = makeAccepted('work', 'Recent Work', 3, 'secret-work-seat');
    await store.saveCouncil(recentPersonal);
    await store.saveCouncil(oldPersonal);
    await store.saveCouncil(recentWork);

    // GET /api/councils/:id includes councilDelta
    const detailRes = await fetch(`${base}/api/councils/${recentPersonal.id}`, { headers });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { councilDelta?: { verdict: string; proposalsCount: number } };
    expect(detail.councilDelta?.proposalsCount).toBe(1);

    // Window filtering: 7d sees only recentPersonal (1), all sees both (2)
    const w7 = (await (await fetch(`${base}/api/analytics?workspace=personal&window=7d&scope=workspace`, { headers })).json()) as { totalCouncils: number };
    const wAll = (await (await fetch(`${base}/api/analytics?workspace=personal&window=all&scope=workspace`, { headers })).json()) as { totalCouncils: number };
    expect(w7.totalCouncils).toBe(1);
    expect(wAll.totalCouncils).toBe(2);

    // Invalid window/scope rejected with 400
    expect((await fetch(`${base}/api/analytics?workspace=personal&window=99d`, { headers })).status).toBe(400);
    expect((await fetch(`${base}/api/analytics?workspace=personal&scope=other`, { headers })).status).toBe(400);

    // Global scope is fail-closed opt-in (0 workspaces opted in initially)
    const g0 = (await (await fetch(`${base}/api/analytics?workspace=personal&scope=global`, { headers })).json()) as { totalCouncils: number; optedInWorkspaceCount: number };
    expect(g0.totalCouncils).toBe(0);
    expect(g0.optedInWorkspaceCount).toBe(0);

    // Confidential and still-sealed Round 1 councils in opted-in workspaces are excluded from global scope
    const confidentialWork = makeAccepted('work', 'Confidential Deal', 1, 'secret-deal-seat');
    confidentialWork.dataClass = 'confidential';
    await store.saveCouncil(confidentialWork);
    const blindWork = createCouncil({
      workspaceId: 'work', title: 'Blind In-Flight', problem: 'Still sealed', chairSeatId: 'chair-1',
      seats: [{ seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' }, { seatId: 's1', displayName: 'P1', vendor: 'openai', wakeMode: 'manual', role: 'proposer' }],
    });
    await store.saveCouncil(blindWork);

    // Opt in 'work' workspace -> global scope sees only non-confidential unsealed work council with ANONYMIZED seatId
    const optRes = await fetch(`${base}/api/settings/analytics`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ workspaceId: 'work', shareGlobalLeaderboard: true }),
    });
    expect(optRes.status).toBe(200);
    // Subsequent model update must succeed and must not clobber shareGlobalLeaderboard
    const modelRes = await fetch(`${base}/api/settings/models`, { method: 'PUT', headers, body: JSON.stringify({ workspaceId: 'work', openaiModel: 'gpt-4.1' }) });
    expect(modelRes.status).toBe(200);
    const g1 = (await (await fetch(`${base}/api/analytics?workspace=personal&scope=global&window=7d`, { headers })).json()) as {
      totalCouncils: number;
      optedInWorkspaceCount: number;
      leaderboard: Array<{ seatId: string; vendor: string }>;
    };
    expect(g1.totalCouncils).toBe(1);
    expect(g1.optedInWorkspaceCount).toBe(1);
    expect(g1.leaderboard.some((r) => r.seatId === 'secret-work-seat')).toBe(false);
    expect(g1.leaderboard.some((r) => r.seatId === 'openai')).toBe(true);
  });
});
