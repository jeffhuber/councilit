import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Council, DraftVersion } from '@councilit/shared';
import { DecisionCanvas } from '../src/components/DecisionCanvas';

const TS = '2027-01-02T10:00:00.000Z';

const makeDraft = (): DraftVersion => ({
  version: 1, councilId: 'CI-M16-IMPACT', briefRevision: 1, chairSeatId: 'hub-chair',
  markdown: '# Recommendation\nAdopt Option B.', whatCouldChange: 'Pricing shifts.',
  versionNote: 'Final', draftHash: 'sha256:impact-v1', dispositions: [], createdAt: TS,
});

const makeCouncil = (overrides: Partial<Council> = {}): Council => ({
  id: 'CI-M16-IMPACT', workspaceId: 'u_beta', title: 'Vendor Selection', problem: 'Pick the right database.',
  category: 'strategy', dataClass: 'personal_nonsensitive', mode: 'live', status: 'accepted', paused: false,
  round: 1, maxRounds: 2, quorumCount: 2, budgetCapUsd: 2, briefRevision: 1, constraints: [], evaluationCriteria: [],
  criteriaLocked: true, chairSeatId: 'hub-chair',
  seats: [{ seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 }],
  assignments: [], contributions: [], drafts: [makeDraft()], findings: [], signOffs: {}, ownerQueue: [], handoffTrace: [],
  attachments: [], seatCursors: {}, seatMetrics: {}, evaluations: [], anonMap: {}, nextCursor: 1,
  createdAt: TS, updatedAt: TS, ...overrides,
});

const renderCanvas = (council: Council) =>
  renderToStaticMarkup(
    React.createElement(DecisionCanvas, {
      council, ownerKey: '', subTab: 'canvas', selectedDraftIdx: null,
      onSelectDraftIdx: () => {}, onChangeSubTab: () => {}, onUnseal: async () => {},
      onBlindVote: async () => {}, onVerifyCrux: async () => {}, onRecordRetro: async () => {},
      onRecordDecisionImpact: async () => {},
    }),
  );

describe('M16.3a — Decision Impact Prompt in DecisionCanvas', () => {
  it('renders the 1-question prompt with 4 pill choices on accepted and killed councils', () => {
    const acceptedHtml = renderCanvas(makeCouncil({
      status: 'accepted',
      accepted: { ownerId: 'u1', draftVersion: 1, draftHash: 'sha256:impact-v1', acceptedAt: TS, scopeNote: 'text_only_no_external_action' },
    }));
    expect(acceptedHtml).toContain('Did this council change your decision?');
    for (const label of ['Changed my choice', 'Refined my plan', 'Confirmed my view', 'No impact']) {
      expect(acceptedHtml).toContain(label);
    }
    expect(acceptedHtml).not.toContain('Saved');

    const killedNoDraftHtml = renderCanvas(makeCouncil({ status: 'killed', drafts: [] }));
    expect(killedNoDraftHtml).toContain('Did this council change your decision?');
    expect(killedNoDraftHtml).toContain('Changed my choice');
    expect(killedNoDraftHtml).toContain('No impact');
  });

  it('does not render the prompt while a council is still in round1_blind', () => {
    const blindHtml = renderCanvas(makeCouncil({ status: 'round1_blind', drafts: [] }));
    expect(blindHtml).not.toContain('Did this council change your decision?');
  });

  it('highlights the active recorded choice and shows Saved state cleanly', () => {
    const ratedHtml = renderCanvas(makeCouncil({
      status: 'accepted',
      decisionImpact: { impact: 'refined', recordedAt: TS, actorId: 'u1', actorName: 'Tester' },
    }));
    expect(ratedHtml).toContain('Saved');
    expect(ratedHtml).toMatch(/class="btn btn-sm btn-primary" aria-pressed="true"[^>]*>Refined my plan<\/button>/);
    expect(ratedHtml).toMatch(/class="btn btn-sm " aria-pressed="false"[^>]*>Changed my choice<\/button>/);
  });
});
