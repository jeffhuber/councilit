import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Contribution, Council, DraftVersion, Finding } from '@councilit/shared';
import { buildDraftDeltaSummary, computeDraftDiff, MAX_DIFF_LINES } from '../src/components/draftDiff';
import { DraftDiffView } from '../src/components/DraftDiffView';
import { ProposalCompare } from '../src/components/ProposalCompare';
import { getVendorTheme } from '../src/components/vendorColors';

const TS = '2026-12-23T00:00:00.000Z';
const makeProposal = (o: Partial<Contribution> = {}): Contribution => ({
  id: 'c1', councilId: 'CI-M14', assignmentId: 'a1', seatId: 'seat-claude', vendor: 'anthropic',
  modelId: 'claude-sonnet-4-6', round: 1, briefRevision: 1, kind: 'proposal',
  summary: 'Staged canary recommendation', body: '## Plan\nAdopt **Option A** with staged rollout.',
  contentHash: 'sha256:aaaa1111', sealed: false, stale: false, findings: [], createdAt: TS, cursor: 1, ...o,
});
const makeDraft = (o: Partial<DraftVersion> = {}): DraftVersion => ({
  version: 1, councilId: 'CI-M14', briefRevision: 1, chairSeatId: 'chair-1',
  markdown: '# Recommendation\nShip fast.\n\n## Risks\nNo rollback plan.',
  whatCouldChange: 'Cost spikes.', versionNote: 'Initial synthesis', draftHash: 'sha256:draft1',
  dispositions: [], createdAt: TS, ...o,
});
const makeFinding = (o: Partial<Finding> = {}): Finding => ({
  id: 'f-p0', councilId: 'CI-M14', round: 1, briefRevision: 1, draftVersion: 1,
  seatId: 'seat-gpt', vendor: 'openai', modelId: 'gpt-5.4', severity: 'P0',
  summary: 'Missing rollback trigger', evidence: 'Risks omits threshold', proposedFix: 'Add error-rate rollback',
  citedUrls: [], precheck: { urlsChecked: 0, urlsPassed: 0, pricesParsed: 0, warnings: [] },
  status: 'accepted', createdAt: TS, ...o,
});
const makeCouncil = (o: Partial<Council> = {}): Council => ({
  id: 'CI-M14', workspaceId: 'personal', title: 'Migration Strategy', problem: 'Choose rollout',
  category: 'strategy', dataClass: 'personal_nonsensitive', mode: 'live', status: 'ready_to_accept',
  paused: false, round: 2, maxRounds: 2, quorumCount: 2, budgetCapUsd: 5, briefRevision: 1,
  constraints: [], evaluationCriteria: [], criteriaLocked: true, chairSeatId: 'chair-1',
  seats: [
    { seatId: 'chair-1', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
    { seatId: 'seat-claude', displayName: 'Claude Seat', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
    { seatId: 'seat-gpt', displayName: 'GPT Seat', vendor: 'openai', modelId: 'gpt-5.4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
  ],
  assignments: [], contributions: [], drafts: [], findings: [], signOffs: {}, ownerQueue: [],
  handoffTrace: [], attachments: [], seatCursors: {}, seatMetrics: {}, evaluations: [],
  anonMap: { 'seat-claude': 'Proposal A', 'seat-gpt': 'Proposal B' }, nextCursor: 1, createdAt: TS, updatedAt: TS, ...o,
});

describe('M14.1a Editorial Studio: ProposalCompare & DraftDiffView', () => {
  it('resolves vendor themes and custom fallback', () => {
    expect([
      getVendorTheme('anthropic').colorVar, getVendorTheme('openai').label, getVendorTheme('google').colorVar,
      getVendorTheme('xai').colorVar, getVendorTheme('cognition').colorVar, getVendorTheme('ollama').label, getVendorTheme('acme').label,
    ]).toEqual(['var(--vendor-anthropic)', 'OpenAI', 'var(--vendor-google)', 'var(--vendor-xai)', 'var(--vendor-cognition)', 'Ollama', 'Custom']);
  });

  it('computes line diffs with heading tracking, large-draft reordering, and balanced truncation', () => {
    const diff = computeDraftDiff('# Decision\nKeep legacy queue.\n## Risks\nNo fallback.', '# Decision\nAdopt durable queue.\n## Risks\nNo fallback.\nAdd alerts.');
    expect(diff).toMatchObject({ truncated: false, removedCount: 1, addedCount: 2, unchangedCount: 3 });
    expect(diff.lines.find((l) => l.type === 'remove')?.section).toBe('Decision');
    expect(diff.lines.find((l) => l.text === 'Add alerts.')?.section).toBe('Risks');

    const base = ['# Intro', ...Array.from({ length: MAX_DIFF_LINES + 20 }, (_, i) => `Line ${i}`)];
    const reordered = [...base];
    [reordered[200], reordered[201]] = [reordered[201], reordered[200]];
    const reorderDiff = computeDraftDiff(base.join('\n'), reordered.join('\n'));
    expect(reorderDiff).toMatchObject({ truncated: true, removedCount: 2, addedCount: 2 });
    expect(reorderDiff.lines.find((l) => l.type === 'add')?.section).toBe('Intro');

    const replaced = computeDraftDiff(
      Array.from({ length: MAX_DIFF_LINES + 50 }, (_, i) => `Old ${i}`).join('\n'),
      Array.from({ length: MAX_DIFF_LINES + 50 }, (_, i) => `New ${i}`).join('\n'),
    );
    expect(replaced.truncated).toBe(true);
    expect(replaced.lines.some((l) => l.type === 'remove')).toBe(true);
    expect(replaced.lines.some((l) => l.type === 'add')).toBe(true);
  });

  it('links P0/P1 findings across multi-version ranges and detects artifact changes', () => {
    const v1 = makeDraft({ version: 1, artifactHtml: '<p>v1</p>' });
    const v2 = makeDraft({ version: 2, draftHash: 'sha256:d2', dispositions: [{ findingId: 'f-p0', severity: 'P0', decision: 'accepted', reason: 'Added 1% rollback.' }] });
    const v3 = makeDraft({ version: 3, draftHash: 'sha256:d3', artifactHtml: '<p>v3</p>', dispositions: [{ findingId: 'f-p1', severity: 'P1', decision: 'rejected', reason: 'Atomic deploy.' }] });
    const findings = [makeFinding(), makeFinding({ id: 'f-p1', severity: 'P1', summary: 'Split by tenant', status: 'rejected' })];
    const summary = buildDraftDeltaSummary(v1, v3, findings, [v1, v2, v3]);
    expect(summary.artifactChanged).toBe(true);
    expect(summary.acceptedBlocking[0]).toMatchObject({ findingId: 'f-p0', vendor: 'openai', summary: 'Missing rollback trigger' });
    expect(summary.rejectedBlocking.map((d) => d.findingId)).toEqual(['f-p1']);
    expect(buildDraftDeltaSummary(v2, v2, findings, [v1, v2, v3]).dispositions).toEqual([]);
  });

  it('enforces blind-sealing and relayed non-quorum integrity in ProposalCompare', () => {
    const sealed = makeCouncil({
      status: 'round1_blind',
      contributions: [
        makeProposal({ id: 'c1', sealed: true, body: 'TOP_SECRET_BODY', summary: 'SECRET_SUM' }),
        makeProposal({ id: 'c2', seatId: 'seat-gpt', vendor: 'openai', modelId: 'gpt-5.4', sealed: true, body: 'GPT_SECRET', contentHash: 'sha256:bbbb2222' }),
      ],
    });
    const sealedHtml = renderToStaticMarkup(React.createElement(ProposalCompare, { council: sealed, defaultBlindMode: false, onBlindVote: async () => {} }));
    expect(sealedHtml).toContain('Proposal A');
    for (const s of ['TOP_SECRET_BODY', 'SECRET_SUM', 'GPT_SECRET', 'anthropic', 'claude-sonnet-4-6', 'gpt-5.4', '--vendor-anthropic']) expect(sealedHtml).not.toContain(s);

    const unsealed = makeCouncil({
      contributions: [
        makeProposal({ id: 'c1', body: 'Adopt staged canary rollout.' }),
        makeProposal({ id: 'c2', seatId: 'seat-gpt', vendor: 'openai', modelId: 'gpt-5.4', provenance: 'relayed_by_orchestrator', externalMetadata: { claimedParticipant: 'External Architect', claimedModel: 'ext-v1' }, summary: 'Blue-green cutover', body: 'Use blue-green switchover.', contentHash: 'sha256:bbbb2222' }),
      ],
      evaluations: [{ id: 'ev1', councilId: 'CI-M14', seatId: 'seat-claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', category: 'strategy', evaluatorType: 'owner_blind_vote', evaluatorId: 'u1', blindWinner: true, createdAt: TS }],
    });

    const blindHtml = renderToStaticMarkup(React.createElement(ProposalCompare, { council: unsealed, currentUserId: 'u1', defaultBlindMode: true, onBlindVote: async () => {} }));
    for (const s of ['Proposal A', 'External Proposal (Relayed)', 'Adopt staged canary rollout.', 'Starred Best']) expect(blindHtml).toContain(s);
    for (const s of ['Claude Seat', 'Anthropic', 'OpenAI', 'claude-sonnet-4-6', 'gpt-5.4', '--vendor-anthropic']) expect(blindHtml).not.toContain(s);

    const revealedHtml = renderToStaticMarkup(React.createElement(ProposalCompare, { council: unsealed, currentUserId: 'u1', defaultBlindMode: false, onBlindVote: async () => {} }));
    for (const s of ['Claude Seat', 'Anthropic', 'External Architect', 'Relayed · Non-Quorum', 'ext-v1']) expect(revealedHtml).toContain(s);
    expect(revealedHtml).not.toContain('GPT Seat');
  });

  it('renders DraftDiffView empty/single states and v1 -> v2 diff with P0/P1 dispositions', () => {
    expect(renderToStaticMarkup(React.createElement(DraftDiffView, { council: makeCouncil({ drafts: [] }) }))).toContain('No synthesis drafts generated yet');
    expect(renderToStaticMarkup(React.createElement(DraftDiffView, { council: makeCouncil({ drafts: [makeDraft()] }) }))).toContain('Initial synthesis draft');
    const council = makeCouncil({
      findings: [makeFinding({ id: 'f-1', summary: 'Add automated rollback gate' })],
      drafts: [
        makeDraft({ version: 1 }),
        makeDraft({ version: 2, markdown: '# Recommendation\nShip fast.\n\n## Risks\nRollback automatically at >1% 5xx.', draftHash: 'sha256:draft2', dispositions: [{ findingId: 'f-1', severity: 'P0', decision: 'accepted', reason: 'Added automated 1% 5xx rollback gate.' }] }),
      ],
    });
    const html = renderToStaticMarkup(React.createElement(DraftDiffView, { council }));
    for (const s of ['+1 added', '-1 removed', '1 accepted P0/P1 fix', 'Changes Driven by Critique (v1 → v2)', 'Add automated rollback gate', 'Rollback automatically at &gt;1% 5xx.']) expect(html).toContain(s);
  });
});
