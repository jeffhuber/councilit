import { describe, expect, it } from 'vitest';
import { closeBlindRound, createCouncil, recoverFailedProposers, retireExpiredAssignments, submitContribution } from '@councilit/shared';
import { buildCouncilCompletionContract } from '../src/byoo.js';

function buildDegradedPilotCouncil() {
  const council = createCouncil({
    id: 'CI-PILOT-DEGRADED',
    workspaceId: 'personal',
    title: 'Betty Lane Front Gate',
    problem: 'Evaluate front gate options.',
    category: 'consumer',
    dataClass: 'personal_nonsensitive',
    mode: 'live',
    deliberationDepth: 'thorough',
    quorumCount: 4,
    budgetCapUsd: 10,
    allowPaidCloudSeats: true,
    enableWebGrounding: true,
    chairSeatId: 'hub-chair',
    seats: [
      { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 600 },
      { seatId: 'claude-cloud', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'gemini-cloud', displayName: 'Gemini', vendor: 'google', modelId: 'gemini-2.5-pro', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'grok-cloud', displayName: 'Grok', vendor: 'xai', modelId: 'grok-4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
    ],
  });
  council.attachments = [
    {
      id: 'att_req_1',
      filename: 'site-photo.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 120_000,
      sha256: 'abc',
      tier: 'required',
      uploadedBy: 'owner',
      uploadedAt: new Date().toISOString(),
    },
  ];
  council.evidenceRevision = 14;
  const openaiAsgn = council.assignments.find((a) => a.seatId === 'openai-cloud')!;
  submitContribution(council, {
    seatId: 'openai-cloud',
    assignmentId: openaiAsgn.id,
    expectedBriefRevision: 1,
    kind: 'proposal',
    summary: 'SECRET BLIND SUMMARY THAT MUST NEVER LEAK',
    body: 'SECRET BLIND BODY referencing att_req_1',
    costUsd: 0.174336,
    vendorVerified: true,
  });
  council.seatEvidenceDelivery = {
    'openai-cloud': {
      manifestRevision: 14,
      deliveredDirectly: ['att_req_1'],
      deliveredViaContactSheet: [],
      omitted: [],
    },
  };
  council.handoffTrace.push(
    { id: 'tr_1', councilId: council.id, seatId: 'claude-cloud', round: 1, stage: 'wake_sent', detail: 'hosted_claim:proposer:a1|reserve=1.250000', createdAt: new Date().toISOString() },
    { id: 'tr_2', councilId: council.id, seatId: 'claude-cloud', round: 1, stage: 'wake_sent', detail: 'hosted_release:hosted_claim:proposer:a1', createdAt: new Date().toISOString() },
    { id: 'tr_3', councilId: council.id, seatId: 'claude-cloud', round: 1, stage: 'skipped', detail: 'Hosted seat skipped: Anthropic HTTP 400 (image dimensions exceed 2000px)', createdAt: new Date().toISOString() },
    { id: 'tr_4', councilId: council.id, seatId: 'gemini-cloud', round: 1, stage: 'skipped', detail: 'Hosted seat skipped: budget cap exceeded', createdAt: new Date().toISOString() },
    { id: 'tr_5', councilId: council.id, seatId: 'grok-cloud', round: 1, stage: 'skipped', detail: 'Hosted seat skipped: budget cap exceeded', createdAt: new Date().toISOString() },
  );
  // Expire remaining assignments -> degraded
  retireExpiredAssignments(council, new Date(Date.now() + 700_000));
  return council;
}

describe('CI-CB08B6 Recovery & Diagnostics: Blind-Safe Owner Telemetry & Targeted retry_proposers', () => {
  it('surfaces PROPOSER_QUORUM_FAILED, spend, per-seat failures, and blind-safe delivery coverage without leaking sealed content', () => {
    const council = buildDegradedPilotCouncil();
    expect(council.status).toBe('degraded');
    const completion = buildCouncilCompletionContract({
      council,
      warRoomBaseUrl: 'https://councilit.ai',
      capabilities: {
        runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
        hostedProviders: { anthropic: true, openai: true, google: true },
        xaiConfigured: true,
        xaiAutoEnabled: true,
        hasDevinWebhook: false,
      },
      includeChairDiagnostics: true,
    });

    expect(completion.blockerCode).toBe('PROPOSER_QUORUM_FAILED');
    expect(completion.recommendedNextAction).toContain('retry_proposers');
    expect(completion.recommendedNextAction).not.toMatch(/Wait for active 'degraded'/);
    expect(completion.spend).toEqual({
      spentUsd: 0.174336,
      budgetCapUsd: 10,
      outstandingReservedUsd: 0,
      remainingHeadroomUsd: 9.825664,
    });
    expect(completion.proposerProgress?.sealedCount).toBe(1);
    expect(completion.proposerProgress?.failedOrTimedOutCount).toBe(3);
    expect(completion.proposerProgress?.seats.find((s) => s.seatId === 'openai-cloud')?.status).toBe('sealed');
    expect(completion.proposerProgress?.seats.find((s) => s.seatId === 'claude-cloud')?.lastError).toContain('2000px');
    expect(completion.evidenceVerification.coverageBySeat['openai-cloud']?.deliveredDirectly).toEqual(['att_req_1']);
    // Strictly blind-safe: never exposes citations or proposal text while sealed
    expect(completion.evidenceVerification.coverageBySeat['openai-cloud']?.citedIds).toEqual([]);
    expect(JSON.stringify(completion)).not.toContain('SECRET BLIND');
  });

  it('retries only failed proposers while preserving sealed proposals, briefRevision, quorumCount, and attachments', () => {
    const council = buildDegradedPilotCouncil();
    const rec = recoverFailedProposers(council, { expectedBriefRevision: 1 });
    expect(rec.councilStatus).toBe('round1_blind');
    expect(rec.briefRevision).toBe(1);
    expect(rec.preservedSealedSeatIds).toEqual(['openai-cloud']);
    expect(rec.retriedSeatIds).toEqual(['claude-cloud', 'gemini-cloud', 'grok-cloud']);
    expect(rec.assignmentIds).toHaveLength(3);
    expect(council.quorumCount).toBe(4);
    expect(council.budgetCapUsd).toBe(10);
    expect(council.contributions.filter((c) => c.seatId === 'openai-cloud' && c.sealed && !c.stale)).toHaveLength(1);
    // Refuses to duplicate-dispatch an already-sealed seat
    expect(() => recoverFailedProposers(council, { seatIds: ['openai-cloud'] })).toThrow(/already has a sealed/i);
    // Refuses to duplicate-dispatch an already-active seat
    expect(() => recoverFailedProposers(council, { seatIds: ['claude-cloud'] })).toThrow(/already has an active/i);

    // Retried seats must NOT double-count toward quorum (1 sealed + 1 retried submit = 2 < quorum 4 -> stays round1_blind)
    const claudeNewAsgn = council.assignments.filter((a) => a.seatId === 'claude-cloud' && a.status === 'active').at(-1)!;
    submitContribution(council, {
      seatId: 'claude-cloud',
      assignmentId: claudeNewAsgn.id,
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: 'Claude retried',
      body: 'Claude body',
      vendorVerified: true,
    });
    expect(council.status).toBe('round1_blind');

    // Once unsealed, retry_proposers must refuse to reopen Blind Round 1
    closeBlindRound(council);
    council.status = 'degraded';
    expect(() => recoverFailedProposers(council)).toThrow(/already unsealed/i);
  });
});
