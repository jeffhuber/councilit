import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptDraft,
  createCouncil,
  getAssuranceSummary,
  proposeDraft,
  recoverChairAssignment,
  submitContribution,
} from '@councilit/shared';
import { buildCouncilCompletionContract, type WorkspaceRuntimeCapabilities } from '../src/byoo.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

const HOSTED_CAPS: WorkspaceRuntimeCapabilities = {
  runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
  hostedProviders: { anthropic: true, openai: true, google: true },
  xaiConfigured: true,
  xaiAutoEnabled: true,
  hasDevinWebhook: false,
};

async function mcpCall(baseUrl: string, token: string, method: string, params?: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: { content?: Array<{ text: string }> };
    error?: { code: number; message: string; data?: { code?: string } };
  };
}

function makeFourVendorThoroughCouncil() {
  const c = createCouncil({
    title: 'Betty Lane Gate Architecture',
    problem: 'Evaluate front gate operator designs across reliability, rain resistance, and cost.',
    deliberationDepth: 'thorough',
    allowPaidCloudSeats: true,
    budgetCapUsd: 10,
    quorumCount: 4,
    chairSeatId: 'hub-chair',
    seats: [
      { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', vendorVerified: true, modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 600 },
      { seatId: 'claude-cloud', displayName: 'Claude', vendor: 'anthropic', vendorVerified: true, modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', vendorVerified: true, modelId: 'gpt-5.4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'gemini-cloud', displayName: 'Gemini', vendor: 'google', vendorVerified: true, modelId: 'gemini-2.5-pro', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'grok-cloud', displayName: 'Grok', vendor: 'xai', vendorVerified: true, modelId: 'grok-4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
    ],
  });
  for (const sid of ['claude-cloud', 'openai-cloud', 'gemini-cloud', 'grok-cloud']) {
    const asgn = c.assignments.find((a) => a.seatId === sid && a.phase === 'round1_blind')!;
    submitContribution(c, {
      seatId: sid,
      assignmentId: asgn.id,
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: `${sid} proposal`,
      body: `Detailed analysis from ${sid}.`,
      costUsd: 1.126837,
      vendorVerified: true,
    });
  }
  return c;
}

describe('CI-CB08B6 diagnostics: BUDGET_EXCEEDED shortfall, truthful assurance, extracted-text coverage, and cap recovery', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  it('never reports verified_council before a draft exists or while thorough critique is incomplete', () => {
    const c = makeFourVendorThoroughCouncil();
    // 4 verified proposals unsealed, status=synthesizing, drafts=[]
    expect(c.status).toBe('synthesizing');
    expect(c.drafts.length).toBe(0);

    const beforeDraft = getAssuranceSummary(c);
    expect(beforeDraft.verifiedVendorCount).toBe(4);
    expect(beforeDraft.draftReady).toBe(false);
    expect(beforeDraft.assuranceLevel).toBe('advisory_insufficient_quorum');

    const contractBefore = buildCouncilCompletionContract({
      council: c,
      warRoomBaseUrl: 'https://councilit.ai',
      capabilities: HOSTED_CAPS,
      includeChairDiagnostics: true,
    });
    expect(contractBefore.assuranceLevel).toBe('advisory_insufficient_quorum');
    expect(contractBefore.draftReady).toBe(false);

    // Publish Draft v1 opening critique round -> still NOT verified_council while critiquing!
    const chairAsgn = c.assignments.find((a) => a.seatId === 'hub-chair' && a.status === 'active')!;
    proposeDraft(c, {
      chairSeatId: 'hub-chair',
      assignmentId: chairAsgn.id,
      expectedBriefRevision: 1,
      markdown: '## Draft v1',
      whatCouldChange: 'New bids.',
      versionNote: 'v1',
      openCritiqueRound: true,
      chairVendorVerified: true,
    });
    expect(c.status).toBe('critiquing');
    expect(getAssuranceSummary(c).assuranceLevel).toBe('advisory_insufficient_quorum');
    expect(getAssuranceSummary(c).draftReady).toBe(true);
    // Force-accepting a draft from critiquing must NOT label assuranceLevel as verified_council
    const forceAccepted = structuredClone(c);
    acceptDraft(forceAccepted, 'owner', forceAccepted.drafts[0].draftHash);
    expect(getAssuranceSummary(forceAccepted).assuranceLevel).toBe('advisory_insufficient_quorum');

    // All 4 critics sign off -> transitions to ready_to_accept -> now verified_council & protocolComplete!
    const draftHash = c.drafts[0].draftHash;
    for (const sid of ['claude-cloud', 'openai-cloud', 'gemini-cloud', 'grok-cloud']) {
      const asgn = c.assignments.find((a) => a.seatId === sid && a.phase === 'critiquing')!;
      submitContribution(c, {
        seatId: sid,
        assignmentId: asgn.id,
        expectedBriefRevision: 1,
        expectedDraftHash: draftHash,
        kind: 'sign_off',
        summary: `${sid} sign-off`,
        body: 'No blocking findings.',
        vendorVerified: true,
      });
    }
    expect(c.status).toBe('ready_to_accept');
    const contractDone = buildCouncilCompletionContract({
      council: c,
      warRoomBaseUrl: 'https://councilit.ai',
      capabilities: HOSTED_CAPS,
      includeChairDiagnostics: true,
    });
    expect(contractDone.assuranceLevel).toBe('verified_council');
    expect(contractDone.draftReady).toBe(true);
    expect(contractDone.quorumMet).toBe(true);

    // Below-quorum Round 1 (e.g. only 3 of 4 proposers) must NOT certify quorumMet
    const belowQuorum = structuredClone(c);
    belowQuorum.contributions = belowQuorum.contributions.filter((x) => !(x.seatId === 'grok-cloud' && x.kind === 'proposal'));
    const belowContract = buildCouncilCompletionContract({
      council: belowQuorum,
      warRoomBaseUrl: 'https://councilit.ai',
      capabilities: HOSTED_CAPS,
      includeChairDiagnostics: true,
    });
    expect(belowContract.quorumMet).toBe(false);
  });

  it('excludes former Chairs retained for draft history from requiredCritics and assurance checks (including legacy role=proposer)', () => {
    const c = makeFourVendorThoroughCouncil();
    const chairAsgn = c.assignments.find((a) => a.seatId === 'hub-chair' && a.status === 'active')!;
    const v1 = proposeDraft(c, {
      chairSeatId: 'hub-chair', assignmentId: chairAsgn.id, expectedBriefRevision: 1,
      markdown: '## Draft v1', whatCouldChange: 'Bids.', versionNote: 'v1', openCritiqueRound: true, chairVendorVerified: true,
    });
    for (const sid of ['claude-cloud', 'openai-cloud', 'gemini-cloud', 'grok-cloud']) {
      const a = c.assignments.find((x) => x.seatId === sid && x.phase === 'critiquing')!;
      submitContribution(c, {
        seatId: sid, assignmentId: a.id, expectedBriefRevision: 1, expectedDraftHash: v1.draftHash,
        kind: sid === 'openai-cloud' ? 'critique' : 'sign_off',
        summary: `${sid} review`, body: 'Details.',
        ...(sid === 'openai-cloud' ? { findings: [{ severity: 'P1', summary: 'Drainage', evidence: 'Photo', proposedFix: 'Add check', citedUrls: [] }] } : {}),
        vendorVerified: true,
      });
    }
    expect(c.status).toBe('revising');
    // Reassign Chair to claude-chair (preserving hub-chair for Draft v1 attribution)
    const rec = recoverChairAssignment(c, {
      action: 'reassign_chair',
      expectedBriefRevision: 1,
      newChairSeat: { seatId: 'claude-chair', displayName: 'Claude Code (Chair)', vendor: 'anthropic', vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 900 },
    });
    expect(c.seats.find((s) => s.seatId === 'hub-chair')?.role).toBe('chair');
    proposeDraft(c, {
      chairSeatId: 'claude-chair', assignmentId: rec.assignmentId, expectedBriefRevision: 1, expectedDraftHash: v1.draftHash,
      markdown: '## Draft v2', whatCouldChange: 'Bids.', versionNote: 'v2',
      dispositions: [{ findingId: c.findings[0].id, decision: 'accepted', reason: 'Added drainage check.' }],
      openCritiqueRound: false, chairVendorVerified: true,
    });
    expect(c.status).toBe('ready_to_accept');
    const afterReassign = buildCouncilCompletionContract({ council: c, warRoomBaseUrl: 'https://councilit.ai', capabilities: HOSTED_CAPS, includeChairDiagnostics: true });
    expect(afterReassign.critiqueVerification.requiredCount).toBe(4);
    expect(afterReassign.critiqueVerification.missingCritics).toEqual([]);
    expect(afterReassign.critiqueVerification.allParticipatingVendorsCritiqued).toBe(true);
    expect(afterReassign.assuranceLevel).toBe('verified_council');

    // Legacy persisted councils where former Chair had role='proposer' also stay clean
    const legacy = structuredClone(c);
    legacy.seats.find((s) => s.seatId === 'hub-chair')!.role = 'proposer';
    const afterLegacy = buildCouncilCompletionContract({ council: legacy, warRoomBaseUrl: 'https://councilit.ai', capabilities: HOSTED_CAPS, includeChairDiagnostics: true });
    expect(afterLegacy.critiqueVerification.requiredCount).toBe(4);
    expect(afterLegacy.critiqueVerification.missingCritics).toEqual([]);
    expect(afterLegacy.assuranceLevel).toBe('verified_council');

    // A non-current seat merely labeled role='chair' with no chair-only history must NOT bypass critique
    const spoofed = structuredClone(c);
    spoofed.seats.push({ seatId: 'extra-chair-labeled', displayName: 'Extra', vendor: 'openai', vendorVerified: true, modelId: 'gpt-4.1', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 });
    const afterSpoof = buildCouncilCompletionContract({ council: spoofed, warRoomBaseUrl: 'https://councilit.ai', capabilities: HOSTED_CAPS, includeChairDiagnostics: true });
    expect(afterSpoof.critiqueVerification.missingCritics).toEqual(['extra-chair-labeled']);
    expect(afterSpoof.assuranceLevel).toBe('advisory_insufficient_quorum');
  });

  it('diagnoses BUDGET_EXCEEDED with exact shortfall over ASSIGNMENT_EXPIRED and hides spend details from non-owners', () => {
    const c = makeFourVendorThoroughCouncil();
    const chairAsgn = c.assignments.find((a) => a.seatId === 'hub-chair' && a.status === 'active')!;
    chairAsgn.status = 'timed_out';
    c.status = 'degraded';
    c.handoffTrace.push({
      id: 'tr_budget1',
      councilId: c.id,
      seatId: 'hub-chair',
      round: 1,
      stage: 'skipped',
      detail: `Built-in Hub Chair skipped: Council ${c.id} budget cap exceeded ($4.5073 spent + $7.1111 est > $10.00 cap).`,
      createdAt: new Date(Date.parse(chairAsgn.createdAt) + 5_000).toISOString(),
    });

    const ownerContract = buildCouncilCompletionContract({
      council: c,
      warRoomBaseUrl: 'https://councilit.ai',
      capabilities: HOSTED_CAPS,
      includeChairDiagnostics: true,
    });
    expect(ownerContract.blockerCode).toBe('BUDGET_EXCEEDED');
    expect(ownerContract.budgetShortfall).toBeDefined();
    expect(ownerContract.budgetShortfall!.seatId).toBe('hub-chair');
    expect(ownerContract.budgetShortfall!.requiredReservationUsd).toBeCloseTo(7.1111, 4);
    expect(ownerContract.budgetShortfall!.remainingHeadroomUsd).toBeCloseTo(5.492652, 4);
    expect(ownerContract.budgetShortfall!.shortfallUsd).toBeCloseTo(1.618448, 4);
    expect(ownerContract.budgetShortfall!.recommendedBudgetCapUsd).toBe(11.62);
    expect(ownerContract.budgetShortfall!.exceedsHardMaxCap).toBe(false);
    expect(ownerContract.blockerRemediation).toContain('budget_cap_usd=11.62');

    // Non-owner read must not leak budget shortfall diagnostics
    const peerContract = buildCouncilCompletionContract({
      council: c,
      warRoomBaseUrl: 'https://councilit.ai',
      capabilities: HOSTED_CAPS,
      includeChairDiagnostics: false,
    });
    expect(peerContract.blockerCode).toBe('NONE');
    expect(peerContract.budgetShortfall).toBeUndefined();
  });

  it('counts deliveredAsExtractedText separately from deliveredDirectly without falsely flagging missingRequired', () => {
    const c = makeFourVendorThoroughCouncil();
    c.evidenceRevision = 2;
    c.attachments = [
      {
        id: 'att_pdf1',
        filename: 'RNA-296-Viking.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 500_000,
        tier: 'required',
        uploadedBy: 'owner',
        uploadedAt: new Date().toISOString(),
      },
      {
        id: 'att_img1',
        filename: 'gate-photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 300_000,
        tier: 'required',
        uploadedBy: 'owner',
        uploadedAt: new Date().toISOString(),
      },
    ];
    c.seatEvidenceDelivery = {
      'hub-chair': { manifestRevision: 2, deliveredDirectly: ['att_pdf1', 'att_img1'], deliveredViaContactSheet: [], omitted: [] },
      'claude-cloud': { manifestRevision: 2, deliveredDirectly: ['att_pdf1', 'att_img1'], deliveredViaContactSheet: [], omitted: [] },
      'openai-cloud': { manifestRevision: 2, deliveredDirectly: ['att_pdf1', 'att_img1'], deliveredViaContactSheet: [], omitted: [] },
      'gemini-cloud': { manifestRevision: 2, deliveredDirectly: ['att_pdf1', 'att_img1'], deliveredViaContactSheet: [], omitted: [] },
      'grok-cloud': {
        manifestRevision: 2,
        deliveredDirectly: ['att_img1'],
        deliveredViaContactSheet: [],
        deliveredAsExtractedText: ['att_pdf1'],
        omitted: [],
      },
    };
    const contract = buildCouncilCompletionContract({
      council: c,
      warRoomBaseUrl: 'https://councilit.ai',
      capabilities: HOSTED_CAPS,
      includeChairDiagnostics: true,
    });
    expect(contract.evidenceVerification.coverageBySeat['grok-cloud'].deliveredAsExtractedText).toEqual(['att_pdf1']);
    expect(contract.evidenceVerification.coverageBySeat['grok-cloud'].missingRequired).toEqual([]);
    expect(contract.evidenceVerification.requiredEvidenceDeliveredToAll).toBe(true);
  });

  it('allows owner-authorized budget_cap_usd increase on council_recover(retry_assignment) while enforcing hard $50 max and preserving proposals', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const c = makeFourVendorThoroughCouncil();
    const chairAsgn = c.assignments.find((a) => a.seatId === 'hub-chair' && a.status === 'active')!;
    chairAsgn.status = 'timed_out';
    c.status = 'degraded';
    await store.saveCouncil(c, 'test.setup', 'owner');

    // Reject cap > $50 hard max
    const tooHigh = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_recover',
      arguments: { council_id: c.id, action: 'retry_assignment', expected_brief_revision: 1, budget_cap_usd: 55 },
    });
    expect(tooHigh.error?.data?.code).toBe('INVALID_INPUT');

    // Reject lowering cap below current $10
    const tooLow = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_recover',
      arguments: { council_id: c.id, action: 'retry_assignment', expected_brief_revision: 1, budget_cap_usd: 8 },
    });
    expect(tooLow.error?.data?.code).toBe('INVALID_INPUT');

    // Reject non-numeric cap
    const badType = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_recover',
      arguments: { council_id: c.id, action: 'retry_assignment', expected_brief_revision: 1, budget_cap_usd: true },
    });
    expect(badType.error?.data?.code).toBe('INVALID_INPUT');

    // Valid cap increase to $50 preserves all 4 proposals and briefRevision=1
    const okRes = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_recover',
      arguments: { council_id: c.id, action: 'retry_assignment', expected_brief_revision: 1, budget_cap_usd: 50 },
    });
    expect(okRes.error).toBeUndefined();
    const parsed = JSON.parse(okRes.result!.content![0].text);
    expect(parsed.recovered).toBe(true);
    expect(parsed.briefRevision).toBe(1);
    expect(parsed.councilStatus).toBe('synthesizing');

    const saved = (await store.getCouncil(c.id))!;
    expect(saved.budgetCapUsd).toBe(50);
    expect(saved.briefRevision).toBe(1);
    expect(saved.contributions.filter((x) => x.kind === 'proposal' && !x.stale)).toHaveLength(4);
  });
});
