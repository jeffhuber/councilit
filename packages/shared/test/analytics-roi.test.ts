import { describe, expect, it } from 'vitest';
import {
  acceptDraft, closeBlindRound, computeAnalyticsLeaderboard, computeCouncilDelta, computeDecisionRoiSummary, createCouncil, proposeDraft,
  ProtocolError, recordOutcomeRetro, steerCouncil, submitContribution, type OutcomeRetroRating,
} from '../src/index.js';

const seats = [
  { seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual' as const, role: 'chair' as const },
  { seatId: 'seat-a', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'manual' as const, role: 'proposer' as const },
  { seatId: 'seat-b', displayName: 'GPT', vendor: 'openai', wakeMode: 'manual' as const, role: 'proposer' as const },
];
const ts = (iso: string) => new Date(iso);

describe('Decision ROI summary & outcome retro', () => {
  it('returns zeroed summary with nulls for empty list', () => {
    expect(computeDecisionRoiSummary([])).toEqual({
      totalCouncils: 0, acceptedCouncils: 0, critiquedCouncils: 0, p0p1RevisionLiftCount: 0,
      p0p1RevisionLiftRate: null, uniqueCatchCount: 0, totalSpendUsd: 0,
      avgCostPerVerifiedDecisionUsd: null, medianTurnaroundSec: null, attentionCompressionRatio: null,
      retro: { totalRated: 0, heldUp: 0, mixed: 0, reversed: 0, heldUpRate: null },
    });
  });

  it('validates recordOutcomeRetro rules and updates CAS fields on accepted councils', () => {
    const c = createCouncil({ id: 'CI-R1', title: 'Retro Test', problem: 'Should we ship X?', chairSeatId: 'chair', seats }, ts('2026-01-01T00:00:00Z'));
    expect(() => recordOutcomeRetro(c, 'held_up')).toThrowError(ProtocolError);
    try { recordOutcomeRetro(c, 'held_up'); } catch (e) { expect((e as ProtocolError).code).toBe('COUNCIL_NOT_ACCEPTED'); }

    submitContribution(c, { seatId: 'seat-a', expectedBriefRevision: 1, kind: 'proposal', summary: 'A', body: 'Body A' }, ts('2026-01-01T00:01:00Z'));
    submitContribution(c, { seatId: 'seat-b', expectedBriefRevision: 1, kind: 'proposal', summary: 'B', body: 'Body B' }, ts('2026-01-01T00:02:00Z'));
    if (c.status === 'round1_blind') closeBlindRound(c, ts('2026-01-01T00:02:01Z'));
    const draft = proposeDraft(c, { chairSeatId: 'chair', expectedBriefRevision: 1, markdown: '# Plan', whatCouldChange: 'Cost', versionNote: 'v1' }, ts('2026-01-01T00:03:00Z'));
    acceptDraft(c, 'owner', draft.draftHash, ts('2026-01-01T00:04:00Z'));

    expect(() => recordOutcomeRetro(c, 'bogus' as OutcomeRetroRating)).toThrowError(/Invalid outcome retro rating/);
    expect(() => recordOutcomeRetro(c, 'held_up', 'x'.repeat(501))).toThrowError(/500 characters/);

    const prevCursor = c.nextCursor;
    const prevUpdatedAt = c.updatedAt;
    const retro = recordOutcomeRetro(c, 'held_up', '  Worked well after 60 days  ', { id: 'jeff@example.com', name: 'Jeff' }, ts('2026-03-01T00:00:00Z'));
    expect(retro).toEqual({ rating: 'held_up', notes: 'Worked well after 60 days', ratedAt: '2026-03-01T00:00:00.000Z', ratedBy: 'jeff@example.com', ratedByName: 'Jeff' });
    expect(c.nextCursor).toBe(prevCursor + 1);
    expect(Date.parse(c.updatedAt)).toBeGreaterThan(Date.parse(prevUpdatedAt));

    const updated = recordOutcomeRetro(c, 'mixed', '   ', { id: 'owner' }, ts('2026-03-02T00:00:00Z'));
    expect(updated.rating).toBe('mixed');
    expect(updated.notes).toBeUndefined();
  });

  it('computes ROI metrics, retro tallies, and category/workspace filters', () => {
    const c1 = createCouncil({ id: 'CI-ROI-1', workspaceId: 'personal', category: 'strategy', deliberationDepth: 'thorough', title: 'Strategy A', problem: 'Pick GTM strategy.', chairSeatId: 'chair', seats }, ts('2026-01-01T00:00:00Z'));
    steerCouncil(c1, 'owner', 'Keep burn flat', {}, ts('2026-01-01T00:00:30Z'));
    submitContribution(c1, { seatId: 'seat-a', expectedBriefRevision: 2, kind: 'proposal', summary: 'A', body: 'A body', costUsd: 0.25 }, ts('2026-01-01T00:01:00Z'));
    submitContribution(c1, { seatId: 'seat-b', expectedBriefRevision: 2, kind: 'proposal', summary: 'B', body: 'B body', costUsd: 0.75 }, ts('2026-01-01T00:01:30Z'));
    if (c1.status === 'round1_blind') closeBlindRound(c1, ts('2026-01-01T00:01:31Z'));
    const d1 = proposeDraft(c1, { chairSeatId: 'chair', expectedBriefRevision: 2, markdown: '# v1', whatCouldChange: 'Churn', versionNote: 'v1', openCritiqueRound: true }, ts('2026-01-01T00:02:00Z'));
    submitContribution(c1, { seatId: 'seat-b', expectedBriefRevision: 2, expectedDraftHash: d1.draftHash, kind: 'critique', summary: 'Risk', body: 'Margin risk', findings: [{ id: 'f1', severity: 'P1', summary: 'Margin gap', evidence: 'COGS 60%', proposedFix: 'Raise 10%', citedUrls: [] }] }, ts('2026-01-01T00:03:00Z'));
    submitContribution(c1, { seatId: 'seat-a', expectedBriefRevision: 2, expectedDraftHash: d1.draftHash, kind: 'sign_off', summary: 'OK', body: 'Looks good' }, ts('2026-01-01T00:03:10Z'));
    const d2 = proposeDraft(c1, { chairSeatId: 'chair', expectedBriefRevision: 2, expectedDraftHash: d1.draftHash, markdown: '# v2', whatCouldChange: 'Churn', versionNote: 'v2', dispositions: [{ findingId: c1.findings[0].id, decision: 'accepted', reason: 'Updated pricing tier.' }] }, ts('2026-01-01T00:04:00Z'));
    acceptDraft(c1, 'owner', d2.draftHash, ts('2026-01-01T00:05:00Z'));
    recordOutcomeRetro(c1, 'held_up', 'Hit margin target', { id: 'owner', name: 'Jeff' }, ts('2026-02-01T00:00:00Z'));

    const c2 = createCouncil({ id: 'CI-ROI-2', workspaceId: 'personal', category: 'code_review', deliberationDepth: 'thorough', title: 'Code B', problem: 'Review auth middleware.', chairSeatId: 'chair', seats }, ts('2026-01-02T00:00:00Z'));
    submitContribution(c2, { seatId: 'seat-a', expectedBriefRevision: 1, kind: 'proposal', summary: 'A', body: 'A' }, ts('2026-01-02T00:00:20Z'));
    submitContribution(c2, { seatId: 'seat-b', expectedBriefRevision: 1, kind: 'proposal', summary: 'B', body: 'B' }, ts('2026-01-02T00:00:40Z'));
    if (c2.status === 'round1_blind') closeBlindRound(c2, ts('2026-01-02T00:00:41Z'));
    const c2d1 = proposeDraft(c2, { chairSeatId: 'chair', expectedBriefRevision: 1, markdown: '# Auth', whatCouldChange: 'Load', versionNote: 'v1', openCritiqueRound: true }, ts('2026-01-02T00:01:00Z'));
    submitContribution(c2, { seatId: 'seat-a', expectedBriefRevision: 1, expectedDraftHash: c2d1.draftHash, kind: 'sign_off', summary: 'LGTM', body: 'Clean' }, ts('2026-01-02T00:01:10Z'));
    submitContribution(c2, { seatId: 'seat-b', expectedBriefRevision: 1, expectedDraftHash: c2d1.draftHash, kind: 'sign_off', summary: 'LGTM', body: 'Clean' }, ts('2026-01-02T00:01:20Z'));
    c2.spentUsd = 2.0;
    acceptDraft(c2, 'owner', c2d1.draftHash, ts('2026-01-02T00:02:00Z'));
    recordOutcomeRetro(c2, 'reversed', 'Rolled back', { id: 'owner' }, ts('2026-02-02T00:00:00Z'));

    const c3 = createCouncil({ id: 'CI-ROI-3', workspaceId: 'angel', category: 'strategy', title: 'Angel Draft', problem: 'Pick apartment.', chairSeatId: 'chair', seats }, ts('2026-01-03T00:00:00Z'));
    c3.spentUsd = 0.5;

    const personal = computeDecisionRoiSummary([c1, c2, c3], { workspaceId: 'personal' });
    expect(personal).toEqual({
      totalCouncils: 2, acceptedCouncils: 2, critiquedCouncils: 2, p0p1RevisionLiftCount: 1, p0p1RevisionLiftRate: 50,
      uniqueCatchCount: 1, totalSpendUsd: 3, avgCostPerVerifiedDecisionUsd: 1.5, medianTurnaroundSec: 150,
      attentionCompressionRatio: 3, retro: { totalRated: 2, heldUp: 1, mixed: 0, reversed: 1, heldUpRate: 50 },
    });

    const stratOnly = computeDecisionRoiSummary([c1, c2, c3], { category: 'strategy' });
    expect(stratOnly.totalCouncils).toBe(2);
    expect(stratOnly.acceptedCouncils).toBe(1);
    expect(stratOnly.avgCostPerVerifiedDecisionUsd).toBe(1);
    expect(stratOnly.retro).toEqual({ totalRated: 1, heldUp: 1, mixed: 0, reversed: 0, heldUpRate: 100 });
  });

  it('computes blind-safe CouncilDeltaSummary, filters by 7d/30d window, and canonicalizes anonymized global leaderboard entries', () => {
    const now = ts('2026-12-31T12:00:00Z');
    const recent = createCouncil({ workspaceId: 'personal', title: 'Recent', problem: 'Compare A and B', chairSeatId: 'chair', seats }, ts('2026-12-29T12:00:00Z'));
    expect(computeCouncilDelta(recent).verdict).toBe('in_progress');
    expect(computeCouncilDelta(recent).participantScores).toEqual([]);
    submitContribution(recent, { seatId: 'seat-a', kind: 'proposal', summary: 'Pick A', body: 'Body A', expectedBriefRevision: 1 }, ts('2026-12-29T12:01:00Z'));
    submitContribution(recent, { seatId: 'seat-b', kind: 'proposal', summary: 'Pick B', body: 'Body B', expectedBriefRevision: 1 }, ts('2026-12-29T12:02:00Z'));
    proposeDraft(recent, { chairSeatId: 'chair', expectedBriefRevision: 1, markdown: '# Draft v1', whatCouldChange: 'None', versionNote: 'v1', dispositions: [], openCritiqueRound: true }, ts('2026-12-29T12:03:00Z'));
    const d1 = recent.drafts[0]!.draftHash;
    submitContribution(recent, { seatId: 'seat-a', kind: 'critique', summary: 'Fix flaw', body: 'Details', expectedBriefRevision: 1, expectedDraftHash: d1, findings: [{ severity: 'P1', summary: 'Critical catch', evidence: 'Spec', proposedFix: 'Fix' }] }, ts('2026-12-29T12:04:00Z'));
    submitContribution(recent, { seatId: 'seat-b', kind: 'sign_off', summary: 'Concur', body: 'Agree', expectedBriefRevision: 1, expectedDraftHash: d1 }, ts('2026-12-29T12:05:00Z'));
    proposeDraft(recent, { chairSeatId: 'chair', expectedBriefRevision: 1, expectedDraftHash: d1, markdown: '# Draft v2', whatCouldChange: 'None', versionNote: 'v2', dispositions: [{ findingId: recent.findings[0]!.id, decision: 'accepted', reason: 'Fixed' }] }, ts('2026-12-29T12:06:00Z'));

    const delta = computeCouncilDelta(recent);
    expect(delta.verdict).toBe('material_improvement');
    expect(delta.p0p1Accepted).toBe(1);
    expect(delta.highlights.some((h) => h.includes('Critical catch'))).toBe(true);
    expect(computeCouncilDelta(recent, { includePeerSummaries: false }).highlights.some((h) => h.includes('Critical catch'))).toBe(false);

    const old = createCouncil({
      workspaceId: 'personal', title: 'Old', problem: 'Compare X and Y', chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', modelId: 'claude-secret-custom', wakeMode: 'manual', role: 'chair' },
        { seatId: 'secret-seat', displayName: 'Custom', vendor: 'openai', modelId: 'gpt-secret-client', wakeMode: 'manual', role: 'proposer' },
      ],
    }, ts('2026-11-01T12:00:00Z'));
    expect(computeDecisionRoiSummary([recent, old], { window: '7d', now }).totalCouncils).toBe(1);
    expect(computeDecisionRoiSummary([recent, old], { window: 'all', now }).totalCouncils).toBe(2);
    const anon = computeAnalyticsLeaderboard([old], { anonymizeSeats: true, now });
    expect(anon.every((r) => r.seatId !== 'secret-seat' && r.modelId === 'other')).toBe(true);
  });
});
