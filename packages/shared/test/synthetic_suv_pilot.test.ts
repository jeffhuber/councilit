import { describe, expect, it } from 'vitest';
import {
  acceptDraft,
  assertWithinBudget,
  closeBlindRound,
  computeAnalyticsLeaderboard,
  createCouncil,
  DEFAULT_HOSTED_CLOUD_BUDGET_CAP_USD,
  evaluateGate,
  getCouncilSpentUsd,
  getVisibleViewForSeat,
  MAX_HOSTED_CLOUD_BUDGET_CAP_USD,
  proposeDraft,
  ProtocolError,
  recordBlindVote,
  recordSeatCost,
  retireExpiredAssignments,
  steerCouncil,
  submitContribution,
} from '../src/index.js';

describe('Council It Protocol Engine — Codex 5-Listing Synthetic SUV Pilot & Invariants', () => {
  const buildSuvCouncil = () =>
    createCouncil({
      id: 'CI-SUV-PILOT',
      workspaceId: 'personal',
      title: 'Used 4WD SUV in Pittsburgh (<100,000 miles)',
      problem:
        'Find lowest confirmed cash purchase price including mandatory dealer fees for a 4WD SUV with <100,000 miles within 50 miles of Pittsburgh from synthetic listings A-E.',
      category: 'consumer',
      dataClass: 'personal_nonsensitive',
      mode: 'live',
      maxRounds: 3,
      constraints: [
        'Strict 4WD only (exclude AWD)',
        'Strictly fewer than 100,000 miles',
        'Within 50 miles of Pittsburgh',
        'Rank by confirmed cash price including mandatory dealer fees',
      ],
      evaluationCriteria: ['Confirmed total cash price', 'Strict constraint eligibility'],
      chairSeatId: 'devin-council-bot',
      seats: [
        {
          seatId: 'devin-council-bot',
          displayName: 'Devin Council Bot',
          vendor: 'cognition',
          modelId: 'devin-bot',
          wakeMode: 'push_devin_api',
          role: 'chair',
          leaseSeconds: 900,
        },
        {
          seatId: 'claude-code',
          displayName: 'Claude Code',
          vendor: 'anthropic',
          modelId: 'claude-opus-5-5',
          wakeMode: 'push_runner',
          role: 'proposer',
          leaseSeconds: 600,
        },
        {
          seatId: 'antigravity',
          displayName: 'Antigravity',
          vendor: 'google',
          modelId: 'gemini-4-pro',
          wakeMode: 'push_runner',
          role: 'proposer',
          leaseSeconds: 600,
        },
      ],
    });

  it('enforces Blind Round 1 sealing, handles mid-round <95k steer, rejects stale v1 accept & late endorsement, and computes analytics', () => {
    const council = buildSuvCouncil();

    // 1) Claude submits Round 1 proposal first
    const r1Claude = submitContribution(council, {
      seatId: 'claude-code',
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: 'Listing C wins at $11,350 ($11,200 + $150 fee).',
      body: 'Listing B is $11,595 ($10,700 + $895 mandatory fee). Listing C is $11,350. Listing E is at least $11,900 with unknown fees.',
      latencyMs: 14_000,
      costUsd: 0.18,
    });
    expect(r1Claude.accepted).toBe(true);
    expect(r1Claude.contribution.sealed).toBe(true);

    // Blind Round 1 invariant: Antigravity MUST NOT see Claude's sealed proposal
    const agyBlindView = getVisibleViewForSeat(council, 'antigravity');
    expect(agyBlindView.deltaSinceCursor).toHaveLength(0);
    expect(agyBlindView.sealedPeerCount).toBe(1);

    // 2) Antigravity submits independently -> Round 1 auto-unseals to synthesizing
    const r1Agy = submitContribution(council, {
      seatId: 'antigravity',
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: 'Exclude A (AWD) and D (exactly 100,000 mi); C wins at $11,350.',
      body: 'A is AWD, D fails strict <100,000 cutoff. Confirmed winner: C at $11,350.',
      latencyMs: 11_000,
      costUsd: 0.09,
    });
    expect(r1Agy.accepted).toBe(true);
    expect(council.status).toBe('synthesizing');

    // 3) Chair (Devin) publishes v1 and opens Round 2 critique
    const v1 = proposeDraft(council, {
      chairSeatId: 'devin-council-bot',
      expectedBriefRevision: 1,
      markdown: '# Shortlist v1\nWinner: **Listing C** at $11,350 confirmed cash price.',
      whatCouldChange: 'Any mandatory fee disclosure on E or stricter mileage limit.',
      versionNote: 'Initial synthesis from blind Round 1',
      openCritiqueRound: true,
    });
    expect(v1.version).toBe(1);
    expect(council.status).toBe('critiquing');

    // Critique anonymization: Antigravity sees anonymized peer label ("Proposal B"), not "claude-code"
    const agyCritiqueView = getVisibleViewForSeat(council, 'antigravity', 0);
    const peerItem = agyCritiqueView.deltaSinceCursor.find((d) => d.id === r1Claude.contribution.id);
    expect(peerItem?.authorLabel).toBe('Proposal B');
    expect(peerItem?.trustLevel).toBe('untrusted_peer_data');

    // 4) Mid-round Owner Steer: tighten mileage to <95,000
    const steer = steerCouncil(council, 'owner', 'Tighten mileage to under 95,000. Keep 4WD strict.', {
      targetSeatId: 'antigravity',
    });
    expect(steer.briefRevision).toBe(2);
    expect(steer.revokedAssignments).toBe(2);

    // Control Test A: Late endorsement of C against old brief_revision=1 is rejected as stale (history only)
    const lateEndorsement = submitContribution(council, {
      seatId: 'claude-code',
      expectedBriefRevision: 1,
      expectedDraftHash: v1.draftHash,
      kind: 'sign_off',
      summary: 'Endorse Listing C at $11,350.',
      body: 'SIGN-OFF (v1)',
    });
    expect(lateEndorsement.accepted).toBe(false);
    expect(lateEndorsement.stale).toBe(true);
    expect(council.signOffs['claude-code']).toBeUndefined();

    // Control Test B: Stale Accept v1 MUST fail when brief_revision moved to 2
    expect(() => acceptDraft(council, 'owner', v1.draftHash)).toThrow(ProtocolError);

    // 5) Chair publishes v2 under brief_revision=2 flagging needs_evidence (Listing E missing fee)
    const v2 = proposeDraft(council, {
      chairSeatId: 'devin-council-bot',
      expectedBriefRevision: 2,
      markdown: '# Shortlist v2\nC (97,500 mi) and B (99,500 mi) excluded. Only E (88,000 mi) qualifies, but mandatory fees are unknown.',
      whatCouldChange: 'Itemized cash quote for Listing E mandatory dealer fees.',
      versionNote: 'Withdrew C after <95k steer; requesting E fee evidence',
      gateOutcomeHint: 'needs_evidence',
    });
    expect(v2.version).toBe(2);
    expect(council.status).toBe('needs_evidence');

    // 6) Owner supplies simulated $350 fee -> brief_revision=3 -> Chair writes v3 ($12,250) -> Owner accepts v3
    steerCouncil(council, 'owner', 'Dealer quoted $350 mandatory fee for Listing E.');
    const v3 = proposeDraft(council, {
      chairSeatId: 'devin-council-bot',
      expectedBriefRevision: 3,
      markdown: '# Shortlist v3\nWinner: **Listing E** at **$12,250** ($10,400 + $1,500 cash adj + $350 fee).',
      whatCouldChange: 'Pre-purchase inspection findings on Listing E.',
      versionNote: 'Final confirmed cash total for Listing E',
    });
    expect(v3.version).toBe(3);
    expect(council.status).toBe('ready_to_accept');

    // Stale v1/v2 accept still rejected
    expect(() => acceptDraft(council, 'owner', v2.draftHash)).toThrow(ProtocolError);

    const accepted = acceptDraft(council, 'owner', v3.draftHash);
    expect(accepted?.draftVersion).toBe(3);
    expect(accepted?.scopeNote).toBe('text_only_no_external_action');

    // 7) Blind vote + Analytics Leaderboard
    recordBlindVote(council, 'claude-code', 'Caught hidden $895 fee cleanly.');
    const board = computeAnalyticsLeaderboard([council], { category: 'consumer' });
    const claudeRow = board.find((r) => r.seatId === 'claude-code');
    expect(claudeRow?.modelId).toBe('claude-opus-5-5');
    expect(claudeRow?.blindWinRate).toBe(100);
    expect(claudeRow?.onTimeRate).toBe(100);
  });

  it('enforces Quorate anti-whitewashing merge rules (rejects dropped P0/P1 or severity downgrade) and degraded single-vendor gate', () => {
    const council = buildSuvCouncil();
    submitContribution(council, {
      seatId: 'claude-code',
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: 'Proposal 1',
      body: 'Body 1',
    });
    closeBlindRound(council); // Force-unseal with only Claude (Antigravity timed out)
    expect(council.seatMetrics['antigravity'].timedOut).toBe(true);

    const v1Quorate = proposeDraft(council, {
      chairSeatId: 'devin-council-bot',
      expectedBriefRevision: 1,
      markdown: '# v1',
      whatCouldChange: 'Verification',
      versionNote: 'v1',
      openCritiqueRound: true,
    });

    // Claude raises a P0 finding
    const critique = submitContribution(council, {
      seatId: 'claude-code',
      expectedBriefRevision: 1,
      kind: 'critique',
      summary: 'Branded title found on finalist',
      body: 'VIN check shows salvage title at https://example.com/vin-report',
      findings: [
        {
          id: 'fnd_salvage',
          severity: 'P0',
          summary: 'Finalist has branded salvage title',
          evidence: 'VIN check at https://example.com/vin-report',
          proposedFix: 'Remove vehicle from shortlist',
          citedUrls: ['https://example.com/vin-report'],
        },
      ],
    });
    expect(critique.contribution.findings[0].precheck.urlsChecked).toBe(1);

    // Lone P0 blocks clean pass
    expect(evaluateGate(council).outcome).toBe('revising');

    // Expire remaining inactive critic (Antigravity) so critique round closes into 'revising' and opens Chair revising lease
    const agyCrit = council.assignments.find((a) => a.seatId === 'antigravity' && a.phase === 'critiquing' && a.status === 'active')!;
    agyCrit.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    expect(retireExpiredAssignments(council)).toBe(true);
    expect(council.status).toBe('revising');

    // Quorate Rule 1: Chair CANNOT silently omit open P0 finding
    expect(() =>
      proposeDraft(council, {
        chairSeatId: 'devin-council-bot',
        expectedBriefRevision: 1,
        expectedDraftHash: v1Quorate.draftHash,
        markdown: '# v2 ignoring P0',
        whatCouldChange: 'None',
        versionNote: 'Attempted whitewash',
        dispositions: [],
      }),
    ).toThrow(/QUORATE_DROPPED_FINDING|omitted/);

    // Quorate Rule 2: Chair CANNOT downgrade P0 -> P2
    expect(() =>
      proposeDraft(council, {
        chairSeatId: 'devin-council-bot',
        expectedBriefRevision: 1,
        expectedDraftHash: v1Quorate.draftHash,
        markdown: '# v2 downgrading P0',
        whatCouldChange: 'None',
        versionNote: 'Attempted downgrade',
        dispositions: [
          {
            findingId: 'fnd_salvage',
            decision: 'accepted',
            reason: 'Fixed',
            preservedSeverity: 'P2',
          },
        ],
      }),
    ).toThrow(/downgraded/);

    // Proper acceptance resolves P0, records solo catch & citation pass rate
    proposeDraft(council, {
      chairSeatId: 'devin-council-bot',
      expectedBriefRevision: 1,
      expectedDraftHash: v1Quorate.draftHash,
      markdown: '# v2 clean',
      whatCouldChange: 'Inspection',
      versionNote: 'Dropped salvage listing per P0',
      dispositions: [
        {
          findingId: 'fnd_salvage',
          decision: 'accepted',
          reason: 'Verified salvage title and removed listing.',
          preservedSeverity: 'P0',
        },
      ],
    });

    expect(council.seatMetrics['claude-code'].p0Accepted).toBe(1);
    expect(council.seatMetrics['claude-code'].soloCatches).toBe(1);

    // Single-vendor degraded check: council with only 1 vendor produces 'degraded'
    const soloVendorCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'Single vendor check',
      problem: 'Check degraded gate when only one vendor participates.',
      chairSeatId: 'claude-chair',
      seats: [
        {
          seatId: 'claude-chair',
          displayName: 'Claude Chair',
          vendor: 'anthropic',
          modelId: 'claude-opus-5-5',
          wakeMode: 'push_runner',
          role: 'chair',
          leaseSeconds: 600,
        },
        {
          seatId: 'claude-peer',
          displayName: 'Claude Peer',
          vendor: 'anthropic',
          modelId: 'claude-opus-5-5',
          wakeMode: 'push_runner',
          role: 'proposer',
          leaseSeconds: 600,
        },
      ],
    });
    submitContribution(soloVendorCouncil, {
      seatId: 'claude-peer',
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: 'Solo vendor proposal',
      body: 'Only anthropic answered.',
    });
    proposeDraft(soloVendorCouncil, {
      chairSeatId: 'claude-chair',
      expectedBriefRevision: 1,
      markdown: '# Draft',
      whatCouldChange: 'Second vendor',
      versionNote: 'v1',
    });
    expect(soloVendorCouncil.status).toBe('degraded');
  });

  it('auto-unseals on vendor-slot quorum, keeps steer constraints additive, and blocks chair/duplicate quorum bypass', () => {
    const council = createCouncil({
      id: 'CI-M2-QUORUM',
      workspaceId: 'personal',
      title: 'Vendor-slot quorum and additive steer test',
      problem: 'Compare 3 options with vendor-slot auto-unseal and additive steering constraints.',
      constraints: ['Budget <= $500', 'Ships within 1 week'],
      chairSeatId: 'devin-council-bot',
      seats: [
        { seatId: 'devin-council-bot', displayName: 'Devin', vendor: 'cognition', modelId: 'devin', wakeMode: 'push_devin_api', role: 'chair', leaseSeconds: 600 },
        { seatId: 'claude-code', displayName: 'Claude Code', vendor: 'anthropic', modelId: 'claude', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'codex', displayName: 'Codex', vendor: 'openai', modelId: 'gpt-6.2-sol', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'antigravity', displayName: 'Antigravity', vendor: 'google', modelId: 'gemini', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    council.seats.push(
      { seatId: 'claude', displayName: 'Claude Web', vendor: 'anthropic', vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'chatgpt', displayName: 'ChatGPT Web', vendor: 'ChatGPT', vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
    );

    // Invalid negative/NaN cost MUST fail before mutating state
    expect(() =>
      submitContribution(council, { seatId: 'claude', expectedBriefRevision: 1, kind: 'proposal', summary: 'Bad', body: 'Bad', costUsd: Number.NaN }),
    ).toThrow(/Invalid contribution costUsd/);
    expect(council.contributions).toHaveLength(0);

    submitContribution(council, { seatId: 'claude', expectedBriefRevision: 1, kind: 'proposal', summary: 'Claude', body: 'Option A' });
    expect(council.status).toBe('round1_blind');
    submitContribution(council, { seatId: 'chatgpt', expectedBriefRevision: 1, kind: 'proposal', summary: 'ChatGPT', body: 'Option B' });
    expect(council.status).toBe('round1_blind');
    // Chair proposal MUST NOT satisfy missing proposer vendor slot
    submitContribution(council, { seatId: 'devin-council-bot', expectedBriefRevision: 1, kind: 'proposal', summary: 'Chair note', body: 'Chair' });
    expect(council.status).toBe('round1_blind');

    submitContribution(council, { seatId: 'antigravity', expectedBriefRevision: 1, kind: 'proposal', summary: 'Agy', body: 'Option C' });
    expect(council.status).toBe('synthesizing');
    expect(council.seatMetrics['claude-code'].timedOut).toBe(false);
    expect(council.seatMetrics['codex'].timedOut).toBe(false);

    steerCouncil(council, 'owner', 'Must include warranty', { updatedConstraints: ['Must include 2-year warranty', 'Budget <= $500'] });
    expect(council.constraints).toEqual(['Budget <= $500', 'Ships within 1 week', 'Must include 2-year warranty']);

    // Duplicate proposal from one seat cannot satisfy another seat's Round 1 slot
    const dupCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'Duplicate proposal guard',
      problem: 'Ensure one seat posting twice cannot satisfy another seat slot.',
      chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'a2', displayName: 'A2', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    submitContribution(dupCouncil, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: '1st', body: '1st' });
    submitContribution(dupCouncil, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: '2nd', body: '2nd' });
    expect(dupCouncil.status).toBe('round1_blind');

    // Unverified submission completing an assigned slot must NOT let early auto-unseal skip that vendor while another R1 slot is still active
    const unverifiedSlotCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'Unverified vendor slot guard',
      problem: 'Check every assigned vendor before early auto-unsealing.',
      chairSeatId: 'chair',
      quorumCount: 2,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'claude-slot', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'gpt-slot', displayName: 'GPT', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'gpt-2', displayName: 'GPT 2', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'gem-slot', displayName: 'Gem', vendor: 'google', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    submitContribution(unverifiedSlotCouncil, { seatId: 'claude-slot', expectedBriefRevision: 1, kind: 'proposal', summary: 'Unv', body: 'Unv', vendorVerified: false });
    submitContribution(unverifiedSlotCouncil, { seatId: 'gpt-slot', expectedBriefRevision: 1, kind: 'proposal', summary: 'GPT', body: 'GPT', vendorVerified: true });
    submitContribution(unverifiedSlotCouncil, { seatId: 'gem-slot', expectedBriefRevision: 1, kind: 'proposal', summary: 'Gem', body: 'Gem', vendorVerified: true });
    expect(unverifiedSlotCouncil.status).toBe('round1_blind');

    // Recovering a legacy sealed round must revoke any pre-existing active chair leases
    unverifiedSlotCouncil.status = 'synthesizing';
    unverifiedSlotCouncil.assignments.push({
      id: 'asgn_legacy_chair',
      councilId: unverifiedSlotCouncil.id,
      seatId: 'chair',
      round: 1,
      phase: 'synthesizing',
      briefRevision: 1,
      draftHash: null,
      attemptId: 'att_legacy',
      status: 'active',
      leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      createdAt: new Date().toISOString(),
    });
    closeBlindRound(unverifiedSlotCouncil);
    const activeChairLeases = unverifiedSlotCouncil.assignments.filter((a) => a.seatId === 'chair' && a.status === 'active');
    expect(activeChairLeases).toHaveLength(1);
    expect(activeChairLeases[0].id).not.toBe('asgn_legacy_chair');

    // Seat quorum (3) stays separate from distinct-vendor quorum (2) when only 2 vendors are assigned across 4 seats
    const twoVendorFourSeat = createCouncil({
      workspaceId: 'personal',
      title: 'Two-vendor seat quorum check',
      problem: 'Ensure seat quorum=3 auto-unseals with 2 distinct verified vendors.',
      chairSeatId: 'chair',
      quorumCount: 3,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'a2', displayName: 'A2', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o2', displayName: 'O2', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    submitContribution(twoVendorFourSeat, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' });
    submitContribution(twoVendorFourSeat, { seatId: 'o1', expectedBriefRevision: 1, kind: 'proposal', summary: 'O1', body: 'O1' });
    expect(twoVendorFourSeat.status).toBe('round1_blind');
    submitContribution(twoVendorFourSeat, { seatId: 'a2', expectedBriefRevision: 1, kind: 'proposal', summary: 'A2', body: 'A2' });
    expect(twoVendorFourSeat.status).toBe('synthesizing');

    // Extra unassigned vendor aliases must NOT inflate satisfied Round 1 slot count beyond assigned slots
    const aliasQuorumCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'Alias substitution cap',
      problem: 'Cap unassigned vendor substitutes 1-to-1 per assigned slot.',
      chairSeatId: 'chair',
      quorumCount: 3,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o2', displayName: 'O2', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    aliasQuorumCouncil.seats.push(
      { seatId: 'a-extra-1', displayName: 'AE1', vendor: 'anthropic', vendorVerified: true, modelId: 'c', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'a-extra-2', displayName: 'AE2', vendor: 'anthropic', vendorVerified: true, modelId: 'c', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
    );
    submitContribution(aliasQuorumCouncil, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' });
    submitContribution(aliasQuorumCouncil, { seatId: 'o1', expectedBriefRevision: 1, kind: 'proposal', summary: 'O1', body: 'O1' });
    submitContribution(aliasQuorumCouncil, { seatId: 'a-extra-1', expectedBriefRevision: 1, kind: 'proposal', summary: 'AE1', body: 'AE1', vendorVerified: true });
    submitContribution(aliasQuorumCouncil, { seatId: 'a-extra-2', expectedBriefRevision: 1, kind: 'proposal', summary: 'AE2', body: 'AE2', vendorVerified: true });
    expect(aliasQuorumCouncil.status).toBe('round1_blind');

    // A newly verified proposal from an unassigned seat that previously posted unverified MUST still supersede an active vendor slot
    const upgradeSubCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'Verified follow-up supersedes slot',
      problem: 'Allow newly verified submission to supersede active vendor slot after earlier unverified post.',
      chairSeatId: 'chair',
      quorumCount: 2,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'claude-slot', displayName: 'Claude Slot', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'gpt-slot', displayName: 'GPT Slot', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    upgradeSubCouncil.seats.push({
      seatId: 'claude-web',
      displayName: 'Claude Web',
      vendor: 'anthropic',
      vendorVerified: false,
      modelId: 'claude',
      wakeMode: 'manual',
      role: 'proposer',
      leaseSeconds: 600,
    });
    submitContribution(upgradeSubCouncil, { seatId: 'claude-web', expectedBriefRevision: 1, kind: 'proposal', summary: 'Unv', body: 'Unv', vendorVerified: false });
    expect(upgradeSubCouncil.assignments.find((a) => a.seatId === 'claude-slot')?.status).toBe('active');
    submitContribution(upgradeSubCouncil, { seatId: 'claude-web', expectedBriefRevision: 1, kind: 'proposal', summary: 'Ver', body: 'Ver', vendorVerified: true });
    expect(upgradeSubCouncil.assignments.find((a) => a.seatId === 'claude-slot')?.status).toBe('revoked');

    // Obsolete pre-steer Round 1 contributions (even unsealed answers) must NOT count toward evaluateGate vendor participation
    const revGateCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'Obsolete brief rev gate check',
      problem: 'Exclude pre-steer Round 1 contributions from vendor diversity gate.',
      chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'claude', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'gpt', displayName: 'GPT', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    submitContribution(revGateCouncil, {
      seatId: 'claude',
      expectedBriefRevision: 1,
      kind: 'answer',
      summary: 'Pre-steer note',
      body: 'Note',
      findings: [{ severity: 'P1', summary: 'Old rev finding', evidence: 'Old', proposedFix: 'Old' }],
    });
    steerCouncil(revGateCouncil, 'owner', 'Change problem scope in Round 1');
    expect(evaluateGate(revGateCouncil).distinctVendors).toBe(0);
    expect(revGateCouncil.findings.every((f) => f.status === 'rejected')).toBe(true);

    // Expired Round 1 assignment must be rejected as stale even before closeBlindRound
    const claudeR2 = revGateCouncil.assignments.find((a) => a.seatId === 'claude' && a.briefRevision === 2)!;
    claudeR2.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    const expiredBlind = submitContribution(revGateCouncil, { seatId: 'claude', expectedBriefRevision: 2, kind: 'proposal', summary: 'Exp', body: 'Expired' });
    expect(expiredBlind.stale).toBe(true);
    expect(claudeR2.status).toBe('timed_out');

    // Timed-out Round 1 submissions must be rejected as stale
    closeBlindRound(revGateCouncil);
    const timedOutPost = submitContribution(revGateCouncil, {
      seatId: 'gpt',
      expectedBriefRevision: 2,
      kind: 'proposal',
      summary: 'Too late',
      body: 'Submitted after Round 1 timed out',
    });
    expect(timedOutPost.stale).toBe(true);
    expect(timedOutPost.accepted).toBe(false);

    // Expired critique must also be rejected as stale when assignmentId is omitted
    const draftForCritique = proposeDraft(revGateCouncil, {
      chairSeatId: 'chair',
      expectedBriefRevision: 2,
      markdown: '# v1',
      whatCouldChange: 'Critique',
      versionNote: 'v1',
      openCritiqueRound: true,
    });
    const gptCritAsgn = revGateCouncil.assignments.find((a) => a.seatId === 'gpt' && a.phase === 'critiquing')!;
    gptCritAsgn.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    const expiredCrit = submitContribution(revGateCouncil, {
      seatId: 'gpt',
      expectedBriefRevision: 2,
      expectedDraftHash: draftForCritique.draftHash,
      kind: 'critique',
      summary: 'Expired crit',
      body: 'Expired critique without assignmentId',
    });
    expect(expiredCrit.stale).toBe(true);
    expect(gptCritAsgn.status).toBe('timed_out');

    // Sign-off submitted after critique lease expires must also be rejected as stale
    const expiredSignOff = submitContribution(revGateCouncil, {
      seatId: 'gpt',
      expectedBriefRevision: 2,
      expectedDraftHash: draftForCritique.draftHash,
      kind: 'sign_off',
      summary: 'Expired sign-off',
      body: 'Too late',
    });
    expect(expiredSignOff.stale).toBe(true);
    expect(revGateCouncil.signOffs['gpt']).toBeUndefined();

    // retireExpiredAssignments advances blind rounds without requiring another submission
    const sweepCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'Sweep advance',
      problem: 'Advance expired blind rounds without another post.',
      chairSeatId: 'chair',
      quorumCount: 1,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    submitContribution(sweepCouncil, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' });
    const cursorBeforeSweep = sweepCouncil.nextCursor;
    const updatedBeforeSweep = sweepCouncil.updatedAt;
    sweepCouncil.assignments.find((a) => a.seatId === 'o1')!.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    expect(retireExpiredAssignments(sweepCouncil)).toBe(true);
    expect(sweepCouncil.nextCursor).toBe(cursorBeforeSweep + 3);
    expect(sweepCouncil.contributions[0].cursor).toBe(cursorBeforeSweep);
    const sweepChairLease = sweepCouncil.assignments.find((a) => a.seatId === 'chair' && a.status === 'active')!;
    expect(sweepChairLease.cursor).toBe(cursorBeforeSweep + 1);
    expect(sweepCouncil.statusCursor).toBe(cursorBeforeSweep + 2);
    expect(Date.parse(sweepCouncil.updatedAt)).toBeGreaterThan(Date.parse(updatedBeforeSweep));
    expect(sweepCouncil.status).toBe('synthesizing');

    // Degraded below-quorum Round 1 keeps proposals sealed, blocks drafting/unsealed proposals until recovery,
    // restarts cleanly on owner steer, and supports explicit recovery via closeBlindRound even with 0 proposals
    const degradedBlind = createCouncil({
      workspaceId: 'personal',
      title: 'Degraded blind recovery',
      problem: 'Allow steer restart and explicit closeBlindRound recovery after full Round 1 expiry.',
      chairSeatId: 'chair',
      quorumCount: 2,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    submitContribution(degradedBlind, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'Sealed R1' });
    degradedBlind.assignments.find((a) => a.seatId === 'o1')!.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    expect(retireExpiredAssignments(degradedBlind)).toBe(true);
    expect(degradedBlind.status).toBe('degraded');
    expect(degradedBlind.contributions[0].sealed).toBe(true);
    expect(getVisibleViewForSeat(degradedBlind, 'o1').sealedPeerCount).toBe(1);
    const lateDegradedProp = submitContribution(degradedBlind, {
      seatId: 'chair',
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: 'Sneak',
      body: 'Should stay rejected outside round1_blind',
    });
    expect(lateDegradedProp.stale).toBe(true);
    // Owner steer restarts round1_blind with fresh rev-2 assignments
    steerCouncil(degradedBlind, 'owner', 'Restart blind round with updated brief');
    expect(degradedBlind.status).toBe('round1_blind');
    // Expire rev-2 with 0 proposals -> drafting is blocked until owner explicitly recovers via closeBlindRound
    for (const a of degradedBlind.assignments) if (a.status === 'active') a.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    expect(retireExpiredAssignments(degradedBlind)).toBe(true);
    expect(degradedBlind.status).toBe('degraded');
    expect(() =>
      proposeDraft(degradedBlind, {
        chairSeatId: 'chair',
        expectedBriefRevision: 2,
        markdown: '# Premature',
        whatCouldChange: 'None',
        versionNote: 'v1',
      }),
    ).toThrow(/sealed or unrecovered/i);
    closeBlindRound(degradedBlind);
    expect(degradedBlind.status).toBe('synthesizing');

    // Critique assignments bound to a superseded draft must be revoked and rejected even if explicitly passed
    const d1Deg = proposeDraft(degradedBlind, {
      chairSeatId: 'chair',
      expectedBriefRevision: 2,
      markdown: '# v1',
      whatCouldChange: 'c',
      versionNote: 'v1',
      openCritiqueRound: true,
    });
    const d1CritAsgn = degradedBlind.assignments.find((a) => a.seatId === 'a1' && a.phase === 'critiquing' && a.draftHash === d1Deg.draftHash)!;
    // Peer o1 critiques Draft v1 with a P1 finding and a1's critique lease expires -> closes critique round into revising and opens Chair revising lease for Draft v2
    submitContribution(degradedBlind, {
      seatId: 'o1',
      expectedBriefRevision: 2,
      expectedDraftHash: d1Deg.draftHash,
      kind: 'critique',
      summary: 'Need v2 update',
      body: 'Update section 2',
      findings: [{ id: 'p1-sec2', severity: 'P1', summary: 'Fix section 2', evidence: 'e', proposedFix: 'fix', citedUrls: [] }],
    });
    d1CritAsgn.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    expect(retireExpiredAssignments(degradedBlind)).toBe(true);
    expect(d1CritAsgn.status).toBe('timed_out');
    const d2Deg = proposeDraft(degradedBlind, {
      chairSeatId: 'chair',
      expectedBriefRevision: 2,
      expectedDraftHash: d1Deg.draftHash,
      markdown: '# v2',
      whatCouldChange: 'c',
      versionNote: 'v2',
      dispositions: [{ findingId: 'p1-sec2', decision: 'accepted', reason: 'Updated section 2' }],
      openCritiqueRound: true,
    });
    const staleCritById = submitContribution(degradedBlind, {
      seatId: 'a1',
      assignmentId: d1CritAsgn.id,
      expectedBriefRevision: 2,
      expectedDraftHash: d2Deg.draftHash,
      kind: 'critique',
      summary: 'Old critique assignment',
      body: 'Should reject v1 assignment on v2',
    });
    expect(staleCritById.stale).toBe(true);

    // Expired blind round finalizes BEFORE accepting an unassigned substitute proposal
    const expiredSub = createCouncil({
      workspaceId: 'personal',
      title: 'Expired substitute guard',
      problem: 'Finalize expired blind round before accepting unassigned substitutes.',
      chairSeatId: 'chair',
      quorumCount: 2,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    submitContribution(expiredSub, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' });
    expiredSub.seats.push({ seatId: 'o2', displayName: 'O2', vendor: 'openai', vendorVerified: true, modelId: 'gpt', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 });
    expiredSub.assignments.find((a) => a.seatId === 'o1')!.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    const lateSub = submitContribution(expiredSub, { seatId: 'o2', expectedBriefRevision: 1, kind: 'proposal', summary: 'Sub', body: 'Too late' });
    expect(lateSub.stale).toBe(true);
    expect(expiredSub.status).toBe('degraded');

    // Timed-out vendor slot cannot be backfilled by an unassigned substitute while another vendor is still active
    const partialExpSub = createCouncil({
      workspaceId: 'personal',
      title: 'No backfill of expired vendor slot',
      problem: 'Exclude timed_out vendor slots from unassigned substitute quorum.',
      chairSeatId: 'chair',
      quorumCount: 2,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    partialExpSub.seats.push({ seatId: 'o2', displayName: 'O2', vendor: 'openai', vendorVerified: true, modelId: 'gpt', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 });
    partialExpSub.assignments.find((a) => a.seatId === 'o1')!.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    expect(retireExpiredAssignments(partialExpSub)).toBe(true);
    const lateVendorSub = submitContribution(partialExpSub, { seatId: 'o2', expectedBriefRevision: 1, kind: 'proposal', summary: 'Sub', body: 'Late vendor sub' });
    expect(lateVendorSub.stale).toBe(true);
    expect(lateVendorSub.accepted).toBe(false);
    submitContribution(partialExpSub, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' });
    expect(partialExpSub.status).toBe('degraded');
    // Answers submitted during degraded unrecovered Round 1 must stay sealed until closeBlindRound
    const degBlindAns = submitContribution(partialExpSub, {
      seatId: 'o2',
      expectedBriefRevision: 1,
      kind: 'answer',
      summary: 'Degraded blind note',
      body: 'Must remain sealed until unseal',
    });
    expect(degBlindAns.contribution.sealed).toBe(true);
    closeBlindRound(partialExpSub);
    expect(evaluateGate(partialExpSub).distinctVendors).toBe(1);

    // Paused councils must not expire leases or accept posts/drafts
    const pausedCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'Paused guard',
      problem: 'Block lease expiry and posts while paused.',
      chairSeatId: 'chair',
      quorumCount: 1,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    pausedCouncil.paused = true;
    pausedCouncil.assignments[0].leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    expect(retireExpiredAssignments(pausedCouncil)).toBe(false);
    expect(pausedCouncil.assignments[0].status).toBe('active');
    expect(() =>
      submitContribution(pausedCouncil, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' }),
    ).toThrow(/paused/i);
    pausedCouncil.paused = false;

    // Critiques and sign-offs before any synthesis draft exists must be rejected as stale
    const preDraftCrit = submitContribution(pausedCouncil, {
      seatId: 'a1',
      expectedBriefRevision: 1,
      kind: 'critique',
      summary: 'Too early',
      body: 'No draft yet',
    });
    expect(preDraftCrit.stale).toBe(true);
    expect(preDraftCrit.accepted).toBe(false);
  });

  it('Round 29 invariants: follow-up critique gate re-eval, chair draft binding, critique-close lease refresh, 0-reviewer advance', () => {
    const t0 = new Date('2026-12-15T00:00:00Z');
    const c = createCouncil({
      id: 'CI-R29',
      workspaceId: 'personal',
      title: 'Round 29 Invariants',
      problem: 'Test protocol invariants',
      category: 'code_review',
      chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 1800 },
      ],
    }, t0);
    submitContribution(c, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' }, t0);
    submitContribution(c, { seatId: 'o1', expectedBriefRevision: 1, kind: 'proposal', summary: 'O1', body: 'O1' }, t0);
    const d1 = proposeDraft(c, {
      chairSeatId: 'chair',
      expectedBriefRevision: 1,
      markdown: '# v1',
      whatCouldChange: 'x',
      versionNote: 'v1',
      openCritiqueRound: true,
    }, t0);
    expect(c.status).toBe('critiquing');

    // 1. While o1 is still actively critiquing, Chair must NOT receive a revising lease or discard o1's active review;
    //    once o1 finishes critique, critique closes into 'revising' and issues a full chair revising lease.
    submitContribution(c, {
      seatId: 'a1',
      expectedBriefRevision: 1,
      expectedDraftHash: d1.draftHash,
      kind: 'critique',
      summary: 'P0 bug',
      body: 'P0 bug',
      findings: [{ id: 'p0-r29', severity: 'P0', summary: 'Critical flaw', evidence: 'e', proposedFix: 'fix', citedUrls: [] }],
    }, t0);
    expect(c.status).toBe('critiquing');
    expect(() =>
      proposeDraft(c, {
        chairSeatId: 'chair',
        expectedBriefRevision: 1,
        expectedDraftHash: d1.draftHash,
        markdown: '# premature v2',
        whatCouldChange: 'x',
        versionNote: 'too early',
        dispositions: [{ findingId: 'p0-r29', decision: 'accepted', reason: 'fixed' }],
      }, t0),
    ).toThrow(/no active synthesizing\/revising assignment/i);
    const tLate = new Date(t0.getTime() + 1_200_000);
    submitContribution(c, {
      seatId: 'o1',
      expectedBriefRevision: 1,
      expectedDraftHash: d1.draftHash,
      kind: 'sign_off',
      summary: 'ok',
      body: 'ok',
    }, tLate);
    expect(c.status).toBe('revising');
    const activeChairLease = c.assignments.find(
      (a) => a.seatId === 'chair' && a.phase === 'revising' && a.draftHash === d1.draftHash && a.status === 'active',
    );
    expect(activeChairLease).toBeDefined();

    // 2. Stale/unbound chair submission without assignmentId or expectedDraftHash must NOT consume the revising lease
    expect(() =>
      proposeDraft(c, {
        chairSeatId: 'chair',
        expectedBriefRevision: 1,
        markdown: '# stale v1 retry',
        whatCouldChange: 'x',
        versionNote: 'stale',
      }, tLate),
    ).toThrow(/MISSING_DRAFT_BINDING|must supply assignmentId or expectedDraftHash/i);
    expect(activeChairLease!.status).toBe('active');

    // Legitimate v2 bound to refreshed assignmentId clears P0 and enters critique;
    // a non-blocking P2 critique opens an early chair revising lease which must be revoked when critique passes to ready_to_accept
    const d2 = proposeDraft(c, {
      chairSeatId: 'chair',
      assignmentId: activeChairLease!.id,
      expectedBriefRevision: 1,
      expectedDraftHash: d1.draftHash,
      markdown: '# v2',
      whatCouldChange: 'x',
      versionNote: 'v2',
      dispositions: [{ findingId: 'p0-r29', decision: 'accepted', reason: 'fixed' }],
      openCritiqueRound: true,
    }, tLate);
    submitContribution(c, {
      seatId: 'a1',
      expectedBriefRevision: 1,
      expectedDraftHash: d2.draftHash,
      kind: 'critique',
      summary: 'Minor nit',
      body: 'Minor P2 nit only',
      findings: [{ id: 'p2-nit', severity: 'P2', summary: 'Nit', evidence: 'e', proposedFix: 'fix', citedUrls: [] }],
    }, tLate);
    submitContribution(c, { seatId: 'o1', expectedBriefRevision: 1, expectedDraftHash: d2.draftHash, kind: 'sign_off', summary: 'ok', body: 'ok' }, tLate);
    expect(c.status).toBe('ready_to_accept');
    expect(
      c.assignments.some((a) => a.seatId === 'chair' && a.phase === 'revising' && a.draftHash === d2.draftHash && a.status === 'active'),
    ).toBe(false);

    // Chair posting a critique against its own draft must be rejected as stale (never flips ready_to_accept to unserviceable revising)
    const chairSelfCrit = submitContribution(c, {
      seatId: 'chair',
      expectedBriefRevision: 1,
      expectedDraftHash: d2.draftHash,
      kind: 'critique',
      summary: 'Chair self-critique',
      body: 'Should be rejected',
      findings: [{ id: 'chair-p0', severity: 'P0', summary: 'Self P0', evidence: 'e', proposedFix: 'fix', citedUrls: [] }],
    }, tLate);
    expect(chairSelfCrit.stale).toBe(true);
    expect(chairSelfCrit.accepted).toBe(false);
    expect(c.status).toBe('ready_to_accept');

    // 3. Follow-up critique with P0 after critique round already closed re-evaluates gate -> revising + active chair lease
    //    and clears any prior sign-off from the same reviewer on that draft
    expect(c.signOffs['o1']?.draftHash).toBe(d2.draftHash);
    submitContribution(c, {
      seatId: 'o1',
      expectedBriefRevision: 1,
      expectedDraftHash: d2.draftHash,
      kind: 'critique',
      summary: 'Late P0',
      body: 'Late P0',
      findings: [{ id: 'p0-late', severity: 'P0', summary: 'Late P0', evidence: 'e', proposedFix: 'fix', citedUrls: [] }],
    }, tLate);
    expect(c.status).toBe('revising');
    expect(c.signOffs['o1']).toBeUndefined();
    expect(
      c.assignments.some((a) => a.seatId === 'chair' && a.phase === 'revising' && a.draftHash === d2.draftHash && a.status === 'active'),
    ).toBe(true);

    // If the chair revising lease times out into degraded while o1's critique lease (1800s) is still open,
    // a follow-up critique from o1 must NOT revive the expired chair lease!
    const tChairRevExpired = new Date(tLate.getTime() + 900_000); // > 600s chair lease, < 1800s o1 critique lease
    expect(retireExpiredAssignments(c, tChairRevExpired)).toBe(true);
    expect(c.status).toBe('degraded');
    submitContribution(c, {
      seatId: 'o1',
      expectedBriefRevision: 1,
      expectedDraftHash: d2.draftHash,
      kind: 'critique',
      summary: 'Another P0 after chair timeout',
      body: 'Should NOT revive expired chair lease',
      findings: [{ id: 'p0-after-chair-timeout', severity: 'P0', summary: 'Late P0', evidence: 'e', proposedFix: 'fix', citedUrls: [] }],
    }, tChairRevExpired);
    expect(c.status).toBe('degraded');
    expect(
      c.assignments.some((a) => a.seatId === 'chair' && a.phase === 'revising' && a.draftHash === d2.draftHash && a.status === 'active'),
    ).toBe(false);

    // Late answer bound to an expired critique turn's draftHash must be rejected as stale
    const tAfterCritExpiry = new Date(tLate.getTime() + 2_000_000);
    const lateBoundAns = submitContribution(c, {
      seatId: 'o1',
      expectedBriefRevision: 1,
      expectedDraftHash: d2.draftHash,
      kind: 'answer',
      summary: 'Late answer after critique turn expired',
      body: 'Should be rejected as stale',
    }, tAfterCritExpiry);
    expect(lateBoundAns.stale).toBe(true);
    expect(lateBoundAns.accepted).toBe(false);

    // Recovering the expired chair revising lease via steerCouncil MUST preserve open rev-1 P0 blockers
    // (cannot whitewash them on rev 2 without explicit dispositions)
    steerCouncil(c, 'owner', 'Recover chair revision after timeout', undefined, tAfterCritExpiry);
    expect(c.briefRevision).toBe(2);
    expect(evaluateGate(c).openP0).toBeGreaterThanOrEqual(2);
    expect(() =>
      proposeDraft(c, {
        chairSeatId: 'chair',
        expectedBriefRevision: 2,
        expectedDraftHash: d2.draftHash,
        markdown: '# whitewashed rev2',
        whatCouldChange: 'x',
        versionNote: 'Attempted whitewash after steer recovery',
      }, tAfterCritExpiry),
    ).toThrow(/QUORATE_DROPPED_FINDING|omitted from dispositions/i);

    // 4. Sole-chair council proposing draft with openCritiqueRound must not stall in 'critiquing' with 0 reviewers
    const solo = createCouncil({
      id: 'CI-R29-SOLO',
      workspaceId: 'personal',
      title: 'Solo chair',
      problem: 'Solo chair council test',
      category: 'code_review',
      chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 120 },
      ],
    }, t0);
    submitContribution(solo, { seatId: 'chair', expectedBriefRevision: 1, kind: 'proposal', summary: 'solo', body: 'solo' }, t0);
    const synthLease = solo.assignments.find((a) => a.seatId === 'chair' && a.phase === 'synthesizing' && a.status === 'active')!;
    expect(Date.parse(synthLease.leaseExpiresAt) - t0.getTime()).toBe(120_000);
    // Expire chair synthesis lease -> transitions to degraded -> closeBlindRound recovery creates a 2nd lease on rev 1
    // which MUST require assignmentId, and owner steer also recovers cleanly without restarting blind R1
    const tAfterChairLease = new Date(t0.getTime() + 180_000);
    expect(retireExpiredAssignments(solo, tAfterChairLease)).toBe(true);
    expect(solo.status).toBe('degraded');
    closeBlindRound(solo, tAfterChairLease);
    expect(() =>
      proposeDraft(solo, {
        chairSeatId: 'chair',
        expectedBriefRevision: 1,
        markdown: '# stale attempt-1 retry',
        whatCouldChange: 'x',
        versionNote: 'missing assignmentId on recovered lease',
      }, tAfterChairLease),
    ).toThrow(/MISSING_ASSIGNMENT_ID|must supply assignmentId/i);
    steerCouncil(solo, 'owner', 'Retry synthesis after chair timeout', undefined, tAfterChairLease);
    expect(solo.status).toBe('synthesizing');
    const recoveredSynth = solo.assignments.find((a) => a.seatId === 'chair' && a.phase === 'synthesizing' && a.status === 'active')!;
    expect(Date.parse(recoveredSynth.leaseExpiresAt) - tAfterChairLease.getTime()).toBe(120_000);
    proposeDraft(solo, {
      chairSeatId: 'chair',
      assignmentId: recoveredSynth.id,
      expectedBriefRevision: 2,
      markdown: '# solo',
      whatCouldChange: 'x',
      versionNote: 'v1',
      openCritiqueRound: true,
    }, tAfterChairLease);
    expect(solo.status).not.toBe('critiquing');

    // 5. Critique without an open critique assignment (openCritiqueRound=false) must NOT reopen ready_to_accept;
    //    and a verified second-vendor answer upgrades a single-vendor degraded draft to ready_to_accept.
    const degDraft = createCouncil({
      id: 'CI-R32-DEG',
      workspaceId: 'personal',
      title: 'Degraded answer upgrade and no-turn critique guard',
      problem: 'Verify review-turn enforcement and degraded answer re-evaluation',
      category: 'code_review',
      chairSeatId: 'chair',
      quorumCount: 1,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', vendorVerified: false, wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    }, t0);
    submitContribution(degDraft, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' }, t0);
    closeBlindRound(degDraft, t0);
    const degV1 = proposeDraft(degDraft, {
      chairSeatId: 'chair',
      expectedBriefRevision: 1,
      markdown: '# single vendor v1',
      whatCouldChange: 'second vendor',
      versionNote: 'v1',
      openCritiqueRound: false,
    }, t0);
    expect(degDraft.status).toBe('degraded');
    degDraft.seats.push({
      seatId: 'o2',
      displayName: 'O2',
      vendor: 'openai',
      vendorVerified: true,
      modelId: 'gpt-5',
      wakeMode: 'manual',
      role: 'verifier',
      leaseSeconds: 600,
    });
    // Unbound answer (no expectedDraftHash) must NOT upgrade degraded draft or count toward gate distinctVendors
    const unboundAns = submitContribution(degDraft, {
      seatId: 'o2',
      expectedBriefRevision: 1,
      kind: 'answer',
      summary: 'Unbound background note',
      body: 'Not bound to latest draft',
    }, t0);
    expect(unboundAns.accepted).toBe(true);
    expect(degDraft.status).toBe('degraded');
    expect(evaluateGate(degDraft).distinctVendors).toBe(1);
    expect(evaluateGate(degDraft).outcome).toBe('degraded');

    // Verified answer from o1 (whose earlier Round 1 turn timed out, unrelated to current degraded phase)
    // bound to degV1.draftHash upgrades degraded draft to ready_to_accept
    const verifiedAns = submitContribution(degDraft, {
      seatId: 'o1',
      expectedBriefRevision: 1,
      expectedDraftHash: degV1.draftHash,
      kind: 'answer',
      summary: 'Second vendor corroboration',
      body: 'Verified independently',
    }, t0);
    expect(verifiedAns.accepted).toBe(true);
    expect(degDraft.status).toBe('ready_to_accept');

    // Unassigned critique when openCritiqueRound was false must be rejected as stale (cannot reopen ready_to_accept)
    const unassignedCrit = submitContribution(degDraft, {
      seatId: 'o2',
      expectedBriefRevision: 1,
      expectedDraftHash: degV1.draftHash,
      kind: 'critique',
      summary: 'Unassigned P0',
      body: 'No critique round was opened',
      findings: [{ id: 'unassigned-p0', severity: 'P0', summary: 'No turn', evidence: 'e', proposedFix: 'fix', citedUrls: [] }],
    }, t0);
    expect(unassignedCrit.stale).toBe(true);
    expect(unassignedCrit.accepted).toBe(false);
    expect(degDraft.status).toBe('ready_to_accept');

    // 6. Blind read cursor must never advance past a still-sealed peer proposal (so peer sees it after unseal)
    const cursorBlind = createCouncil({
      id: 'CI-R33-CURSOR',
      workspaceId: 'personal',
      title: 'Sealed cursor clamp',
      problem: 'Verify read cursors do not skip still-sealed peer proposals',
      category: 'code_review',
      chairSeatId: 'chair',
      quorumCount: 3,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'g1', displayName: 'G1', vendor: 'google', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    }, t0);
    // Empty/whitespace-only proposals must be rejected before counting toward quorum
    expect(() =>
      submitContribution(cursorBlind, { seatId: 'g1', expectedBriefRevision: 1, kind: 'proposal', summary: '   ', body: '   ' }, t0),
    ).toThrow(/EMPTY_CONTRIBUTION|non-empty/i);

    const a1Prop = submitContribution(cursorBlind, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' }, t0);
    const o1Prop = submitContribution(cursorBlind, { seatId: 'o1', expectedBriefRevision: 1, kind: 'proposal', summary: 'O1', body: 'O1' }, t0);
    const o1BlindView = getVisibleViewForSeat(cursorBlind, 'o1');
    expect(o1BlindView.sealedPeerCount).toBe(1);
    expect(o1BlindView.newCursor).toBe(o1Prop.contribution.cursor);
    // Repeated blind read must NOT return o1's own post again
    const o1SecondBlindView = getVisibleViewForSeat(cursorBlind, 'o1');
    expect(o1SecondBlindView.deltaSinceCursor).toHaveLength(0);
    // Answers submitted during blind Round 1 must also be sealed so neither body nor findings leak before unseal
    const blindAns = submitContribution(cursorBlind, {
      seatId: 'g1',
      expectedBriefRevision: 1,
      kind: 'answer',
      summary: 'Blind note',
      body: 'Should stay sealed until unseal',
      findings: [{ severity: 'P1', summary: 'Blind finding', evidence: 'e', proposedFix: 'f', citedUrls: [] }],
    }, t0);
    expect(blindAns.accepted).toBe(true);
    expect(blindAns.contribution.sealed).toBe(true);
    const o1PreUnseal = getVisibleViewForSeat(cursorBlind, 'o1', 0);
    expect(o1PreUnseal.deltaSinceCursor.some((d) => d.id === blindAns.contribution.id)).toBe(false);

    // Draft-bound answer before any draft exists must be rejected as stale
    const bogusDraftAns = submitContribution(cursorBlind, {
      seatId: 'o1',
      expectedBriefRevision: 1,
      expectedDraftHash: 'sha256:nonexistent',
      kind: 'answer',
      summary: 'Bogus draft ref',
      body: 'No draft exists yet',
    }, t0);
    expect(bogusDraftAns.stale).toBe(true);
    expect(bogusDraftAns.accepted).toBe(false);

    // Unsealing reassigns fresh monotonic cursors so o1 immediately sees a1's newly unsealed proposal
    closeBlindRound(cursorBlind, t0);
    const o1AfterUnseal = getVisibleViewForSeat(cursorBlind, 'o1');
    expect(o1AfterUnseal.deltaSinceCursor.some((d) => d.id === a1Prop.contribution.id)).toBe(true);

    // Custom vendor seats must default to vendorVerified=false in createCouncil
    const customVendorCouncil = createCouncil({
      id: 'CI-R40-CUSTOM',
      workspaceId: 'personal',
      title: 'Custom vendor unverified by default',
      problem: 'Ensure custom vendor seats are never verified by default',
      category: 'code_review',
      chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'custom', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    }, t0);
    expect(customVendorCouncil.seats.find((s) => s.seatId === 'chair')?.vendorVerified).toBe(false);
    expect(customVendorCouncil.seats.find((s) => s.seatId === 'a1')?.vendorVerified).toBe(true);

    // Early unused revising lease times out during critique, critique passes to ready_to_accept,
    // then follow-up P0 reopens ready_to_accept -> MUST issue a fresh active chair lease
    const reopen = createCouncil({
      id: 'CI-R42-REOPEN',
      workspaceId: 'personal',
      title: 'Reopen passed gate after expired early lease',
      problem: 'Ensure follow-up P0 reopening ready_to_accept gets a fresh chair lease',
      category: 'code_review',
      chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 300 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 1800 },
      ],
    }, t0);
    submitContribution(reopen, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' }, t0);
    submitContribution(reopen, { seatId: 'o1', expectedBriefRevision: 1, kind: 'proposal', summary: 'O1', body: 'O1' }, t0);
    const rd1 = proposeDraft(reopen, {
      chairSeatId: 'chair',
      expectedBriefRevision: 1,
      markdown: '# v1',
      whatCouldChange: 'x',
      versionNote: 'v1',
      openCritiqueRound: true,
    }, t0);
    // Early P2 critique opens early chair lease (expires at t0 + 300s)
    submitContribution(reopen, {
      seatId: 'a1',
      expectedBriefRevision: 1,
      expectedDraftHash: rd1.draftHash,
      kind: 'critique',
      summary: 'P2 nit',
      body: 'Minor P2',
      findings: [{ id: 'p2-early', severity: 'P2', summary: 'Nit', evidence: 'e', proposedFix: 'f', citedUrls: [] }],
    }, t0);
    // At t0 + 400s, early chair lease expires as o1 signs off -> passes gate to ready_to_accept
    const tPass = new Date(t0.getTime() + 400_000);
    submitContribution(reopen, {
      seatId: 'o1',
      expectedBriefRevision: 1,
      expectedDraftHash: rd1.draftHash,
      kind: 'sign_off',
      summary: 'ok',
      body: 'ok',
    }, tPass);
    expect(reopen.status).toBe('ready_to_accept');
    // At t0 + 500s, o1 raises a late P0 within its 1800s critique lease WITH explicit assignmentId -> accepted & reopens revising WITH an active chair lease
    const o1CritAssignment = reopen.assignments.find(
      (a) => a.seatId === 'o1' && a.phase === 'critiquing' && a.draftHash === rd1.draftHash,
    )!;
    const tReopen = new Date(t0.getTime() + 500_000);
    const reopenRes = submitContribution(reopen, {
      seatId: 'o1',
      assignmentId: o1CritAssignment.id,
      expectedBriefRevision: 1,
      expectedDraftHash: rd1.draftHash,
      kind: 'critique',
      summary: 'Late P0 reopening passed gate',
      body: 'Critical issue',
      findings: [{ id: 'p0-reopen', severity: 'P0', summary: 'Critical', evidence: 'e', proposedFix: 'f', citedUrls: [] }],
    }, tReopen);
    expect(reopenRes.accepted).toBe(true);
    expect(reopen.status).toBe('revising');
    expect(
      reopen.assignments.some((a) => a.seatId === 'chair' && a.phase === 'revising' && a.draftHash === rd1.draftHash && a.status === 'active'),
    ).toBe(true);

    // 7. Degraded gate re-evaluates consistently when an answer binds to the latest draft via assignmentId (without expectedDraftHash)
    const degAsgn = createCouncil({
      id: 'CI-R50-DEGASGN',
      workspaceId: 'personal',
      title: 'Assignment-bound degraded answer',
      problem: 'Verify assignment-bound answer upgrades degraded draft consistently with evaluateGate',
      category: 'code_review',
      chairSeatId: 'chair',
      quorumCount: 1,
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', vendorVerified: false, wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'a1', displayName: 'A1', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'o1', displayName: 'O1', vendor: 'openai', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    }, t0);
    submitContribution(degAsgn, { seatId: 'a1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A1', body: 'A1' }, t0);
    closeBlindRound(degAsgn, t0);
    const degAsgnV1 = proposeDraft(degAsgn, {
      chairSeatId: 'chair',
      expectedBriefRevision: 1,
      markdown: '# single vendor v1',
      whatCouldChange: 'second vendor',
      versionNote: 'v1',
      openCritiqueRound: true,
    }, t0);
    const o1AsgnCrit = degAsgn.assignments.find((a) => a.seatId === 'o1' && a.phase === 'critiquing')!;
    const a1AsgnCrit = degAsgn.assignments.find((a) => a.seatId === 'a1' && a.phase === 'critiquing')!;
    submitContribution(degAsgn, { seatId: 'a1', assignmentId: a1AsgnCrit.id, expectedBriefRevision: 1, expectedDraftHash: degAsgnV1.draftHash, kind: 'sign_off', summary: 'ok', body: 'ok' }, t0);
    // Simulate o1 critique timing out (so council degrades), then create a fresh active critique/review assignment for o1 on degAsgnV1
    o1AsgnCrit.status = 'completed';
    degAsgn.status = 'degraded';
    const ansRes = submitContribution(degAsgn, {
      seatId: 'o1',
      assignmentId: o1AsgnCrit.id,
      expectedBriefRevision: 1,
      kind: 'answer',
      summary: 'Second vendor confirmation via assignmentId',
      body: 'Verified via assignmentId binding',
    }, t0);
    expect(ansRes.accepted).toBe(true);
    expect(ansRes.contribution.draftHash).toBe(degAsgnV1.draftHash);
    expect(degAsgn.status).toBe('ready_to_accept');
  });

  it('enforces paid cloud opt-in, hard $20 hosted budget ceiling, and preserves unindexed seat spend', () => {
    const paidSeats = [
      { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual' as const, role: 'chair' as const, leaseSeconds: 600 },
      { seatId: 'claude', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'byok_api' as const, role: 'proposer' as const, leaseSeconds: 600 },
    ];
    const freeSeats = [
      { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual' as const, role: 'chair' as const, leaseSeconds: 600 },
      { seatId: 'claude', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'manual' as const, role: 'proposer' as const, leaseSeconds: 600 },
    ];

    // Zero silent paid spillover: byok_api seats cannot be created without explicit allowPaidCloudSeats=true
    expect(() =>
      createCouncil({
        workspaceId: 'angel',
        title: 'Blocked Paid Seat',
        problem: 'Reject byok_api seat when allowPaidCloudSeats is false.',
        chairSeatId: 'chair',
        seats: paidSeats,
      }),
    ).toThrow(/allowPaidCloudSeats=true/);

    const freeCouncil = createCouncil({
      workspaceId: 'angel',
      title: 'Angel Local Check',
      problem: 'Ensure paid cloud seats fail closed without explicit opt-in.',
      chairSeatId: 'chair',
      seats: freeSeats,
    });
    expect(freeCouncil.allowPaidCloudSeats).toBe(false);
    expect(() => assertWithinBudget(freeCouncil, 0.01)).toThrow(/allowPaidCloudSeats=false/);

    // Reject explicit budgetCapUsd > $20 when allowPaidCloudSeats=true
    expect(() =>
      createCouncil({
        workspaceId: 'angel',
        title: 'Over Cap',
        problem: 'Reject cap above $20 for hosted cloud seats.',
        allowPaidCloudSeats: true,
        budgetCapUsd: 25,
        chairSeatId: 'chair',
        seats: paidSeats,
      }),
    ).toThrow(/cannot exceed \$20\.00/);

    // Omitting budgetCapUsd with allowPaidCloudSeats=true defaults to $10
    const paidCouncil = createCouncil({
      workspaceId: 'angel',
      title: 'Angel Hosted Council',
      problem: 'Verify default $10 cap, hard $20 ceiling, and cost accounting.',
      allowPaidCloudSeats: true,
      chairSeatId: 'chair',
      seats: paidSeats,
    });
    expect(paidCouncil.budgetCapUsd).toBe(DEFAULT_HOSTED_CLOUD_BUDGET_CAP_USD);
    expect(MAX_HOSTED_CLOUD_BUDGET_CAP_USD).toBe(20);

    // Sub-microdollar fractional costs must accumulate without rounding down to zero
    for (let i = 0; i < 10; i += 1) {
      recordSeatCost(paidCouncil, 'claude', 1e-7);
    }
    expect(getCouncilSpentUsd(paidCouncil)).toBeCloseTo(1e-6, 9);

    // Record spend for a seat with metrics AND for an unindexed seat (e.g. built-in fallback chair)
    recordSeatCost(paidCouncil, 'claude', 4.0);
    expect(getCouncilSpentUsd(paidCouncil)).toBeCloseTo(4.000001, 6);
    recordSeatCost(paidCouncil, 'hub-fallback-chair', 5.0);
    expect(getCouncilSpentUsd(paidCouncil)).toBeCloseTo(9.000001, 6);
    expect(paidCouncil.spentUsd).toBeCloseTo(9.000001, 6);

    // Submitting a paid byok_api contribution that exceeds the $10 cap must fail closed
    expect(() =>
      submitContribution(paidCouncil, {
        seatId: 'claude',
        expectedBriefRevision: 1,
        kind: 'proposal',
        summary: 'Over-budget proposal',
        body: 'Should be rejected before recording.',
        costUsd: 1.5,
      }),
    ).toThrow(/budget cap exceeded/);

    // Submitting a contribution with costUsd must preserve prior unindexed spend (not overwrite with metrics sum)
    submitContribution(paidCouncil, {
      seatId: 'claude',
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: 'Costed proposal',
      body: 'Body with costUsd',
      costUsd: 0.25,
    });
    expect(getCouncilSpentUsd(paidCouncil)).toBeCloseTo(9.250001, 6);
    expect(paidCouncil.spentUsd).toBeCloseTo(9.250001, 6);

    assertWithinBudget(paidCouncil, 0.74);
    expect(() => assertWithinBudget(paidCouncil, 0.76)).toThrow(/budget cap exceeded/);

    // Defense-in-depth: even if persisted budgetCapUsd were mutated above $20, runtime ceiling still caps at $20
    paidCouncil.budgetCapUsd = 50;
    assertWithinBudget(paidCouncil, 10.74);
    expect(() => assertWithinBudget(paidCouncil, 10.76)).toThrow(/budget cap exceeded/);
  });
});
