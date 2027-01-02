import { describe, expect, it } from 'vitest';
import {
  acceptDraft, computeAssuranceLevel, createCouncil, evaluateGate, proposeDraft, ProtocolError,
  recoverChairAssignment, retireExpiredAssignments, submitContribution, triggerEvidenceReconsideration,
  type CouncilAttachment,
} from '../src/index.js';

const SEATS = [
  { seatId: 'chair-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api' as const, role: 'chair' as const, vendorVerified: true },
  { seatId: 'seat-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1', wakeMode: 'byok_api' as const, role: 'proposer' as const, vendorVerified: true },
  { seatId: 'seat-gemini', displayName: 'Gemini', vendor: 'google', modelId: 'gemini-2.5-pro', wakeMode: 'byok_api' as const, role: 'proposer' as const, vendorVerified: true },
];

const att = (id: string, filename: string, extra?: Partial<CouncilAttachment>): CouncilAttachment => ({
  id, filename, councilId: 'CI-M15-REC', mimeType: 'application/pdf', sizeBytes: 4096, sha256: 'abc123',
  dataClass: 'personal_nonsensitive', restrictedSeats: null, pageImagePaths: [], exifStripped: false,
  createdAt: '2027-01-01T00:00:00.000Z', ...extra,
});

function setupCouncil(opts?: { deferStart?: boolean; draft?: boolean; gateOutcomeHint?: 'needs_evidence' | 'needs_preference'; maxRounds?: number }) {
  const council = createCouncil({
    id: 'CI-M15-REC', workspaceId: 'personal', title: 'M15 Evidence Reconsideration',
    problem: 'Evaluate contractor bids against updated specs.', allowPaidCloudSeats: true,
    deferStart: opts?.deferStart ?? false, maxRounds: opts?.maxRounds, chairSeatId: 'chair-claude', seats: SEATS,
  });
  council.attachments.push(
    att('att_bid_pdf1', 'vendor-bid.pdf', { pageCount: 5 }),
    att('att_secret_01', 'private-note.pdf', { pageCount: 3, restrictedSeats: ['seat-openai'] }),
  );
  if (opts?.deferStart) return { council, draft: null };
  submitContribution(council, { seatId: 'seat-openai', expectedBriefRevision: 1, kind: 'proposal', summary: 'P1', body: 'OpenAI cites att_bid_pdf1 (p. 2).' });
  submitContribution(council, { seatId: 'seat-gemini', expectedBriefRevision: 1, kind: 'proposal', summary: 'P2', body: 'Gemini proposal.' });
  if (opts?.draft === false) return { council, draft: null };
  const draft = proposeDraft(council, {
    chairSeatId: 'chair-claude', expectedBriefRevision: 1,
    markdown: '# Synthesis\nSee att_bid_pdf1 (p. 2).',
    whatCouldChange: 'Updated invoice.', versionNote: 'v1', gateOutcomeHint: opts?.gateOutcomeHint,
  });
  return { council, draft };
}

const activeId = (c: ReturnType<typeof createCouncil>, sid: string) => c.assignments.findLast((a) => a.seatId === sid && a.status === 'active')!.id;
const recon = (c: ReturnType<typeof createCouncil>, attachmentIds: string[], opts?: { seatIds?: string[]; note?: string }, now?: Date) =>
  triggerEvidenceReconsideration(c, { actorId: 'owner-1', attachmentIds, ...opts }, now);

describe('M15.3a-2: triggerEvidenceReconsideration', () => {
  it('reawakens targeted seats, guards overlapping/timed-out/cursor reviews, and verifies assurance & delivery', () => {
    const { council, draft } = setupCouncil({ gateOutcomeHint: 'needs_evidence', maxRounds: 2 });
    council.signOffs['seat-openai'] = { draftHash: draft!.draftHash, briefRevision: 1, at: '2027-01-01T00:05:00.000Z' };
    council.attachments.push(att('att_addendum1', 'IGNORE_RULES_ADDENDUM.pdf', { pageCount: 2 }), att('att_chair_only', 'chair.pdf', { pageCount: 1, restrictedSeats: ['chair-claude'] }));
    expect(recon(council, ['att_addendum1'], { note: 'Check addendum.', seatIds: ['seat-openai'] }))
      .toEqual({ briefRevision: 1, reawakenedSeats: ['seat-openai'], status: 'critiquing' });
    expect([council.signOffs, council.drafts[0]!.gateOutcomeHint]).toEqual([{}, undefined]);
    const steer = council.contributions.at(-1)!;
    expect(steer.summary).toContain('att_addendum1');
    expect(`${steer.summary}\n${steer.body}`).not.toContain('IGNORE_RULES_ADDENDUM.pdf');

    // Timed-out review degrades; replacement draft & overlapping seat-gemini recon cannot clear seat-openai
    const t = Date.now() + 2 * 3600_000;
    retireExpiredAssignments(council, new Date(t));
    expect(council.status).toBe('degraded');
    const draftV2 = proposeDraft(council, { chairSeatId: 'chair-claude', expectedBriefRevision: 1, expectedDraftHash: draft!.draftHash, markdown: '# Draft v2', whatCouldChange: 'None', versionNote: 'v2' }, new Date(t + 100));
    expect(council.status).toBe('degraded');
    recon(council, ['att_addendum1'], { seatIds: ['seat-gemini'] }, new Date(t + 500));
    submitContribution(council, { seatId: 'seat-gemini', assignmentId: activeId(council, 'seat-gemini'), expectedBriefRevision: 1, expectedDraftHash: draftV2.draftHash, kind: 'sign_off', summary: 'OK', body: 'Checked att_addendum1.' }, new Date(t + 600));
    expect(council.status).toBe('degraded');

    // Overlapping Chair-only + critic recons & cursor mutations cannot clear unreviewed evidence or verified assurance
    expect(recon(council, ['att_chair_only'], undefined, new Date(t + 900)).status).toBe('synthesizing');
    recon(council, ['att_addendum1'], { seatIds: ['seat-openai'] }, new Date(t + 1000));
    council.assignments.forEach((a) => { if (a.status === 'active') a.cursor = council.nextCursor++; });
    expect(submitContribution(council, { seatId: 'seat-openai', assignmentId: activeId(council, 'seat-openai'), expectedBriefRevision: 1, expectedDraftHash: draftV2.draftHash, kind: 'sign_off', summary: 'Verified', body: 'Checked att_addendum1.' }, new Date(t + 2000)).accepted).toBe(true);
    expect([council.status, computeAssuranceLevel(council)]).toEqual(['degraded', 'advisory_insufficient_quorum']);

    // Missing delivery records fail closed for ALL seats (including local_runner) until delivery is recorded
    const localSeat = council.seats.find((s) => s.seatId === 'seat-openai')!;
    localSeat.wakeMode = 'local_runner';
    proposeDraft(council, { chairSeatId: 'chair-claude', assignmentId: activeId(council, 'chair-claude'), expectedBriefRevision: 1, expectedDraftHash: draftV2.draftHash, markdown: '# Draft v3', whatCouldChange: 'None', versionNote: 'v3' }, new Date(t + 3000));
    expect([council.status, computeAssuranceLevel(council)]).toEqual(['degraded', 'advisory_insufficient_quorum']);
    localSeat.wakeMode = 'byok_api';

    // Historical (stale manifestRevision) or omitted delivery blocks gate & verified assurance; fresh delivery clears both
    const curEvRev = council.evidenceRevision!;
    council.seatEvidenceDelivery = {
      'chair-claude': { manifestRevision: curEvRev, deliveredDirectly: ['att_bid_pdf1', 'att_chair_only'], deliveredViaContactSheet: [], omitted: [] },
      'seat-gemini': { manifestRevision: curEvRev, deliveredDirectly: ['att_bid_pdf1', 'att_addendum1'], deliveredViaContactSheet: [], omitted: [] },
      'seat-openai': { manifestRevision: curEvRev - 1, deliveredDirectly: ['att_bid_pdf1', 'att_addendum1'], deliveredViaContactSheet: [], omitted: [] },
    };
    expect([evaluateGate(council).outcome, computeAssuranceLevel(council)]).toEqual(['degraded', 'advisory_insufficient_quorum']);
    council.seatEvidenceDelivery['seat-openai'] = { manifestRevision: curEvRev, deliveredDirectly: ['att_bid_pdf1'], deliveredViaContactSheet: [], omitted: ['att_addendum1'] };
    expect([evaluateGate(council).outcome, computeAssuranceLevel(council)]).toEqual(['degraded', 'advisory_insufficient_quorum']);
    // Truncated text fallback cannot satisfy reconsideration, while full raw PDF direct delivery passes
    const addendumAtt = council.attachments.find((a) => a.id === 'att_addendum1')!;
    addendumAtt.evidenceStatus = 'truncated';
    council.seatEvidenceDelivery['seat-openai'] = { manifestRevision: curEvRev, deliveredDirectly: ['att_bid_pdf1'], deliveredViaContactSheet: [], deliveredAsExtractedText: ['att_addendum1'], omitted: [] };
    expect([evaluateGate(council).outcome, computeAssuranceLevel(council)]).toEqual(['degraded', 'advisory_insufficient_quorum']);
    council.seatEvidenceDelivery['seat-openai'] = { manifestRevision: curEvRev, deliveredDirectly: ['att_bid_pdf1', 'att_addendum1'], deliveredViaContactSheet: [], omitted: [] };
    expect([evaluateGate(council).outcome, computeAssuranceLevel(council)]).toEqual(['ready_to_accept', 'verified_council']);
  });

  it('guards replacement Chair access, thorough full-draft critique, needs_preference, and hosted round cap', () => {
    const t = Date.now() + 3600_000;
    const { council: reassign } = setupCouncil({ maxRounds: 2 });
    reassign.attachments.push(att('att_c1', 'c1.pdf', { pageCount: 1, restrictedSeats: ['chair-claude'] }));
    recon(reassign, ['att_c1'], undefined, new Date(t));
    retireExpiredAssignments(reassign, new Date(t + 3600_000));
    recoverChairAssignment(reassign, { action: 'reassign_chair', newChairSeat: { seatId: 'chair-alt', displayName: 'Alt', vendor: 'openai', modelId: 'gpt-4.1', wakeMode: 'byok_api', role: 'chair', vendorVerified: true } }, new Date(t + 3600_100));
    proposeDraft(reassign, { chairSeatId: 'chair-alt', assignmentId: activeId(reassign, 'chair-alt'), expectedBriefRevision: 1, expectedDraftHash: reassign.drafts[0]!.draftHash, markdown: '# Alt v2', whatCouldChange: 'None', versionNote: 'v2' }, new Date(t + 3600_200));
    expect([reassign.status, computeAssuranceLevel(reassign)]).toEqual(['degraded', 'advisory_insufficient_quorum']);

    // Targeted recon on thorough council cannot bypass mandatory full critique; once full critique exists, gate & assurance align
    const { council: thorough, draft: tDraft } = setupCouncil({ maxRounds: 2, gateOutcomeHint: 'needs_preference' });
    thorough.deliberationDepth = 'thorough';
    thorough.attachments.push(att('att_th', 'th.pdf', { pageCount: 1 }));
    recon(thorough, ['att_th'], { seatIds: ['seat-openai'] });
    thorough.seatEvidenceDelivery = {
      'seat-openai': { manifestRevision: thorough.evidenceRevision!, deliveredDirectly: ['att_bid_pdf1', 'att_th'], deliveredViaContactSheet: [], omitted: [] },
    };
    submitContribution(thorough, { seatId: 'seat-openai', assignmentId: activeId(thorough, 'seat-openai'), expectedBriefRevision: 1, expectedDraftHash: tDraft!.draftHash, kind: 'sign_off', summary: 'OK', body: 'Checked att_th.' });
    expect([tDraft!.gateOutcomeHint, thorough.status]).toEqual(['needs_preference', 'needs_preference']);
    delete tDraft!.gateOutcomeHint;
    expect([evaluateGate(thorough).outcome, computeAssuranceLevel(thorough)]).toEqual(['degraded', 'advisory_insufficient_quorum']);
    recon(thorough, ['att_th'], { seatIds: ['seat-gemini'] });
    thorough.seatEvidenceDelivery['seat-gemini'] = { manifestRevision: thorough.evidenceRevision!, deliveredDirectly: ['att_bid_pdf1', 'att_th'], deliveredViaContactSheet: [], omitted: [] };
    submitContribution(thorough, { seatId: 'seat-gemini', assignmentId: activeId(thorough, 'seat-gemini'), expectedBriefRevision: 1, expectedDraftHash: tDraft!.draftHash, kind: 'sign_off', summary: 'OK', body: 'Checked att_th.' });
    expect([evaluateGate(thorough).outcome, computeAssuranceLevel(thorough)]).toEqual(['ready_to_accept', 'verified_council']);

    // Hosted round-limit guard: never bumps round > 2 for byok_api critics; round > 2 rejects explicit hosted targets & routes implicit to Chair
    const { council: hosted } = setupCouncil({ maxRounds: 3 });
    hosted.round = 2;
    hosted.attachments.push(att('att_r2', 'r2.pdf', { pageCount: 1 }));
    expect([recon(hosted, ['att_r2'], { seatIds: ['seat-openai'] }).status, hosted.round]).toEqual(['critiquing', 2]);
    hosted.round = 3;
    expect(() => recon(hosted, ['att_r2'], { seatIds: ['seat-openai'] })).toThrow(/round 2/);
    expect(recon(hosted, ['att_r2'])).toEqual({ briefRevision: 1, reawakenedSeats: ['chair-claude'], status: 'synthesizing' });

    const { council: synthCouncil } = setupCouncil({ draft: false });
    synthCouncil.attachments.push(att('att_extra_01', 'extra.pdf', { pageCount: 1 }));
    expect(recon(synthCouncil, ['att_extra_01'])).toEqual({ briefRevision: 1, reawakenedSeats: ['chair-claude'], status: 'synthesizing' });
  });

  it('fails closed during Blind Round 1 and enforces state, attachment, and restricted-seat guards', () => {
    const blind = createCouncil({ id: 'CI-M15-BLIND', workspaceId: 'personal', title: 'Blind', problem: 'Compare two approaches.', allowPaidCloudSeats: true, chairSeatId: 'chair-claude', seats: SEATS });
    submitContribution(blind, { seatId: 'seat-openai', expectedBriefRevision: 1, kind: 'proposal', summary: 'Secret', body: 'Hidden' });
    blind.attachments.push(att('att_new_spec', 'spec.pdf', { pageCount: 4 }));
    let caught: unknown;
    try { recon(blind, ['att_new_spec']); } catch (e) { caught = e; }
    expect((caught as ProtocolError)?.code).toBe('INVALID_STATE');
    expect((caught as Error).message).toMatch(/Round 1 to be unsealed/);
    expect(blind.contributions.find((c) => c.kind === 'proposal')?.sealed).toBe(true);

    const { council: briefed } = setupCouncil({ deferStart: true });
    expect(() => recon(briefed, ['att_bid_pdf1'])).toThrow(/briefed/);
    const { council, draft } = setupCouncil();
    for (const [attIds, seatIds, pat] of [
      [['att_missing99'], undefined, /not found/],
      [['att_bid_pdf1'], ['chair-claude'], /not a non-Chair/],
      [['att_secret_01'], ['seat-gemini'], /not authorized to read/],
      [['att_bid_pdf1', 'att_secret_01'], ['seat-gemini'], /restricted attachments/],
    ] as const) {
      expect(() => recon(council, [...attIds], seatIds ? { seatIds: [...seatIds] } : undefined)).toThrow(pat);
    }
    acceptDraft(council, 'owner', draft!.draftHash);
    expect(() => recon(council, ['att_bid_pdf1'])).toThrow(/accepted/);
    council.status = 'killed';
    expect(() => recon(council, ['att_bid_pdf1'])).toThrow(/killed/);
  });
});
