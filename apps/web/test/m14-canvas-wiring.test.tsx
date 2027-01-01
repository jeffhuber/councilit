import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Contribution, Council, CouncilAttachment, DraftVersion, Finding } from '@councilit/shared';
import { DecisionCanvas, type CouncilDiagnostics, type CouncilSubTab } from '../src/components/DecisionCanvas';
import { AttachmentsStrip } from '../src/components/DesignArtifactFrame';

const TS = '2026-12-23T00:00:00.000Z';

const makeAttachment = (o: Partial<CouncilAttachment> = {}): CouncilAttachment => ({
  id: 'att-spec', filename: 'architecture-spec.pdf', mimeType: 'application/pdf', sizeBytes: 42_000,
  sha256: 'sha256:att1', extractedMarkdown: 'Page 4 details the rollback SLA.', pageCount: 8, uploadedAt: TS, ...o,
});

const makeProposal = (o: Partial<Contribution> = {}): Contribution => ({
  id: 'prop-1', councilId: 'CI-M14-WIRE', assignmentId: 'asgn-1', seatId: 'seat-claude', vendor: 'anthropic',
  modelId: 'claude-sonnet-4-6', round: 1, briefRevision: 1, kind: 'proposal', summary: 'Canary rollout',
  body: 'Adopt phased rollout with automated rollback.', contentHash: 'sha256:p1', sealed: false, stale: false,
  findings: [], createdAt: TS, cursor: 1, ...o,
});

const makeDraft = (o: Partial<DraftVersion> = {}): DraftVersion => ({
  version: 1, councilId: 'CI-M14-WIRE', briefRevision: 1, chairSeatId: 'hub-chair',
  markdown: '# Decision\nShip staged rollout per architecture-spec.pdf p.4.', whatCouldChange: 'Latency regressions.',
  versionNote: 'Initial synthesis', draftHash: 'sha256:draft1', dispositions: [], createdAt: TS, ...o,
});

const makeFinding = (o: Partial<Finding> = {}): Finding => ({
  id: 'find-1', councilId: 'CI-M14-WIRE', round: 1, briefRevision: 1, draftVersion: 1, seatId: 'seat-gpt',
  vendor: 'openai', modelId: 'gpt-5.4', severity: 'P1', summary: 'Verify budget table in #1',
  evidence: 'architecture-spec.pdf p.4 specifies a hard 1% error cap.', proposedFix: 'Add explicit rollback threshold.',
  citedUrls: [], precheck: { urlsChecked: 0, urlsPassed: 0, pricesParsed: 0, warnings: [] }, status: 'accepted',
  dispositionReason: 'Added 1% threshold to v2.', createdAt: TS, ...o,
});

const makeCouncil = (o: Partial<Council> = {}): Council => ({
  id: 'CI-M14-WIRE', workspaceId: 'personal', title: 'Rollout Architecture', problem: 'Choose deployment strategy',
  category: 'strategy', dataClass: 'personal_nonsensitive', mode: 'live', status: 'ready_to_accept', paused: false,
  round: 2, maxRounds: 2, quorumCount: 2, budgetCapUsd: 5, briefRevision: 1, constraints: [], evaluationCriteria: [],
  criteriaLocked: true, chairSeatId: 'hub-chair',
  seats: [
    { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
    { seatId: 'seat-claude', displayName: 'Claude Seat', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
    { seatId: 'seat-gpt', displayName: 'GPT Seat', vendor: 'openai', modelId: 'gpt-5.4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
  ],
  assignments: [], contributions: [], drafts: [], findings: [], signOffs: {}, ownerQueue: [], handoffTrace: [],
  attachments: [], seatCursors: {}, seatMetrics: {}, evaluations: [],
  anonMap: { 'seat-claude': 'Proposal A', 'seat-gpt': 'Proposal B' }, nextCursor: 1, createdAt: TS, updatedAt: TS, ...o,
});

const renderCanvas = (
  council: Council,
  opts: {
    subTab?: CouncilSubTab;
    isAdmin?: boolean;
    diagnostics?: CouncilDiagnostics | null;
    canSwitchToHubChair?: boolean;
    onRecoverChair?: Parameters<typeof DecisionCanvas>[0]['onRecoverChair'];
  } = {},
) =>
  renderToStaticMarkup(
    React.createElement(DecisionCanvas, {
      council, ownerKey: '', isAdmin: opts.isAdmin, diagnostics: opts.diagnostics,
      canSwitchToHubChair: opts.canSwitchToHubChair, subTab: opts.subTab ?? 'canvas', selectedDraftIdx: null,
      onSelectDraftIdx: () => {}, onChangeSubTab: () => {}, onUnseal: async () => {}, onBlindVote: async () => {},
      onVerifyCrux: async () => {}, onRecordRetro: async () => {}, onRecoverChair: opts.onRecoverChair,
    }),
  );

describe('M14.1c-2 DecisionCanvas Wiring', () => {
  it('renders Compare Versions toggle only when at least 2 drafts exist', () => {
    expect(renderCanvas(makeCouncil({ drafts: [makeDraft({ version: 1 })] }))).not.toContain('Compare Versions');

    const multiHtml = renderCanvas(
      makeCouncil({
        drafts: [
          makeDraft({ version: 1, draftHash: 'sha256:d1' }),
          makeDraft({ version: 2, draftHash: 'sha256:d2' }),
          makeDraft({ version: 3, draftHash: 'sha256:d3' }),
        ],
      }),
    );
    expect(multiHtml).toContain('Compare Versions (v1 → v3)');
  });

  it('renders clickable CitationChips beneath active draft and wires Inspect titles on AttachmentsStrip', () => {
    const council = makeCouncil({
      attachments: [makeAttachment(), makeAttachment({ id: 'att-img', filename: 'diagram.png', mimeType: 'image/png' })],
      drafts: [makeDraft({ markdown: '# Plan\nSee architecture-spec.pdf p.4 and #2 for layout.' })],
    });
    const html = renderCanvas(council, { subTab: 'canvas' });
    expect(html).toContain('Cited Evidence (2)');
    expect(html).toContain('Open evidence #1 architecture-spec.pdf p.4');
    expect(html).toContain('Open evidence #2 diagram.png');
    expect(html).toContain('title="Inspect architecture-spec.pdf"');

    const fallbackHtml = renderToStaticMarkup(
      React.createElement(AttachmentsStrip, { council, imageUris: new Map(), ownerKey: '' }),
    );
    expect(fallbackHtml).toContain('title="Download architecture-spec.pdf"');
  });

  it('renders List / Compare Side-by-Side toggle on proposals sub-tab when >= 2 Round 1 proposals exist and preserves blind sealing', () => {
    expect(renderCanvas(makeCouncil({ contributions: [makeProposal()] }), { subTab: 'proposals' })).not.toContain('Compare Side-by-Side');

    const twoProps = makeCouncil({
      contributions: [
        makeProposal({ id: 'prop-1', seatId: 'seat-claude', sealed: true, body: 'TOP_SECRET_PROPOSAL_BODY' }),
        makeProposal({ id: 'prop-2', seatId: 'seat-gpt', vendor: 'openai', modelId: 'gpt-5.4', contentHash: 'sha256:p2', sealed: true, body: 'SECOND_SECRET_BODY' }),
      ],
    });
    const html = renderCanvas(twoProps, { subTab: 'proposals' });
    expect(html).toContain('Proposal view mode');
    expect(html).toContain('Compare Side-by-Side');
    expect(html).not.toContain('TOP_SECRET_PROPOSAL_BODY');
    expect(html).not.toContain('SECOND_SECRET_BODY');
  });

  it('renders CitationChips on dispositions sub-tab when a P1 finding cites an attachment', () => {
    const html = renderCanvas(
      makeCouncil({ attachments: [makeAttachment()], findings: [makeFinding()] }),
      { subTab: 'dispositions' },
    );
    expect(html).toContain('Verify budget table in #1');
    expect(html).toContain('Open evidence #1 architecture-spec.pdf p.4');
  });

  it('preserves PR #79 Raise Cap and Round-2 Peer Critique recovery banners cleanly', () => {
    const budgetHtml = renderCanvas(
      makeCouncil({ status: 'degraded', allowPaidCloudSeats: true, budgetCapUsd: 10, drafts: [makeDraft()] }),
      {
        isAdmin: true,
        canSwitchToHubChair: true,
        onRecoverChair: async () => {},
        diagnostics: {
          blockerCode: 'BUDGET_EXCEEDED',
          blockerDetail: 'Requires $7.11 reserve, only $5.49 remains.',
          budgetShortfall: {
            seatId: 'hub-chair', spentUsd: 4.51, requiredReservationUsd: 7.11, budgetCapUsd: 10,
            remainingHeadroomUsd: 5.49, shortfallUsd: 1.62, recommendedBudgetCapUsd: 11.62, exceedsHardMaxCap: false,
          },
          assuranceLevel: 'advisory_insufficient_quorum',
          relayedContributionCount: 0,
          handoffCount: 0,
        },
      },
    );
    expect(budgetHtml).toContain('BUDGET_EXCEEDED');
    expect(budgetHtml).toContain('Raise Cap to $11.62 &amp; Retry Chair');

    const critiqueHtml = renderCanvas(
      makeCouncil({ status: 'needs_evidence', deliberationDepth: 'thorough', round: 1, maxRounds: 2, drafts: [makeDraft({ briefRevision: 1 })] }),
      { isAdmin: true, onRecoverChair: async () => {} },
    );
    expect(critiqueHtml).toContain('Round-2 Peer Critique Required');
    expect(critiqueHtml).toContain('Open Round-2 Peer Critique');
  });
});
