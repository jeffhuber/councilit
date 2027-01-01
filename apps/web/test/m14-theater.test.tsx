import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Assignment, Contribution, Council } from '@councilit/shared';
import { BlindChoreography, BlindProposalsView, formatElapsedSeconds, getLiveStageNarration, getSeatTelemetry } from '../src/components/BlindChoreography';

const BASE_TIME = Date.parse('2027-01-01T12:00:00.000Z');
const iso = (offsetMs: number) => new Date(BASE_TIME + offsetMs).toISOString();

const mkAsgn = (seatId: string, phase: Assignment['phase'], status: Assignment['status'], extra: Partial<Assignment> = {}): Assignment => ({
  id: `a_${seatId}_${phase}`, councilId: 'CI-TH-1', seatId, round: 1, phase, briefRevision: 1, draftHash: null,
  attemptId: `t_${seatId}`, status, leaseExpiresAt: iso(300_000), createdAt: iso(0), ...extra,
});

const mkProp = (seatId: string, vendor: string, modelId: string, sealed: boolean, extra: Partial<Contribution> = {}): Contribution => ({
  id: `c_${seatId}`, councilId: 'CI-TH-1', assignmentId: `a_${seatId}_round1_blind`, seatId, vendor, modelId,
  round: 1, briefRevision: 1, kind: 'proposal', summary: 'Summary', body: 'Body', contentHash: `sha256:${seatId}`,
  sealed, stale: false, findings: [], createdAt: iso(0), cursor: 1, ...extra,
});

function makeCouncil(overrides: Partial<Council> = {}): Council {
  return {
    id: 'CI-TH-1', workspaceId: 'personal', title: 'Pick Primary Database', problem: 'Postgres vs SQLite.',
    category: 'strategy', dataClass: 'personal_nonsensitive', mode: 'live', status: 'round1_blind', paused: false,
    round: 1, maxRounds: 2, quorumCount: 2, budgetCapUsd: 5, briefRevision: 1, constraints: [],
    evaluationCriteria: [], criteriaLocked: true, chairSeatId: 'chair-claude',
    seats: [
      { seatId: 'chair-claude', displayName: 'Claude Chair', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
      { seatId: 'p-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      { seatId: 'p-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-5.4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      { seatId: 'p-gemini', displayName: 'Gemini', vendor: 'google', modelId: 'gemini-2.5-pro', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      { seatId: 'p-grok', displayName: 'Grok', vendor: 'xai', modelId: 'grok-4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
    ],
    assignments: [], contributions: [], drafts: [], findings: [], signOffs: {}, ownerQueue: [], handoffTrace: [],
    attachments: [], seatCursors: {}, seatMetrics: {}, evaluations: [],
    anonMap: { 'p-claude': 'Proposal A', 'p-openai': 'Proposal B' },
    nextCursor: 1, createdAt: iso(0), updatedAt: iso(0), ...overrides,
  };
}

describe('M14.1c-1 Live Deliberation Theater', () => {
  it('formats elapsed seconds deterministically and clamps negative or invalid values', () => {
    expect([formatElapsedSeconds(-12), formatElapsedSeconds(Number.NaN), formatElapsedSeconds(0)]).toEqual(['0:00', '0:00', '0:00']);
    expect([formatElapsedSeconds(14.8), formatElapsedSeconds(65), formatElapsedSeconds(754)]).toEqual(['0:14', '1:05', '12:34']);
  });

  it('computes per-seat telemetry for thinking, sealed, critiquing, and timed_out states', () => {
    const blindCouncil = makeCouncil({
      assignments: [
        mkAsgn('p-claude', 'round1_blind', 'active'),
        mkAsgn('p-openai', 'round1_blind', 'completed'),
        mkAsgn('p-grok', 'round1_blind', 'timed_out', { leaseExpiresAt: iso(60_000) }),
        mkAsgn('p-gemini', 'round1_blind', 'revoked'),
      ],
      contributions: [mkProp('p-openai', 'openai', 'gpt-5.4', true)],
      seatMetrics: {
        'p-openai': { councilId: 'CI-TH-1', category: 'strategy', seatId: 'p-openai', vendor: 'openai', modelId: 'gpt-5.4', wakeMode: 'byok_api', latencyMs: 14_200, costUsd: 0.02, costAcus: 0, timedOut: false, citationsChecked: 0, citationsPassed: 0, p0Raised: 0, p0Accepted: 0, p1Raised: 0, p1Accepted: 0, soloCatches: 0, blindWinner: false },
      },
    });
    expect(getSeatTelemetry(blindCouncil, 'p-claude', BASE_TIME + 14_000)).toEqual({ phase: 'thinking', label: 'Thinking', elapsedMs: 14_000 });
    expect(getSeatTelemetry(blindCouncil, 'p-openai', BASE_TIME + 30_000)).toEqual({ phase: 'sealed', label: 'Sealed ✓', elapsedMs: 14_200 });
    expect(getSeatTelemetry(blindCouncil, 'p-grok', BASE_TIME + 90_000)).toEqual({ phase: 'timed_out', label: 'Timed out', elapsedMs: 60_000 });
    expect(getSeatTelemetry(blindCouncil, 'p-gemini', BASE_TIME + 90_000)).toEqual({ phase: 'idle', label: 'Idle', elapsedMs: null });

    const critiqueCouncil = makeCouncil({ status: 'critiquing', assignments: [mkAsgn('p-gemini', 'critiquing', 'active', { createdAt: iso(5_000) })] });
    expect(getSeatTelemetry(critiqueCouncil, 'p-gemini', BASE_TIME + 27_000)).toEqual({ phase: 'critiquing', label: 'Critiquing', elapsedMs: 22_000 });
  });

  it('produces live stage narration across round1_blind, synthesizing, critiquing, and revising', () => {
    const seats = makeCouncil().seats.slice(1);
    const blind = makeCouncil({ contributions: [mkProp('p-claude', 'anthropic', 'claude-sonnet-4-6', true), mkProp('p-openai', 'openai', 'gpt-5.4', true)] });
    expect(getLiveStageNarration(blind, seats)).toMatchObject({ headline: 'Models Thinking Independently', progressLabel: '2 of 4 models sealed' });
    expect(getLiveStageNarration(makeCouncil({ status: 'synthesizing' }), seats)).toMatchObject({ headline: 'Combining Independent Perspectives', progressLabel: 'Synthesizing Draft v1' });

    const draft1 = { version: 1, councilId: 'CI-TH-1', briefRevision: 1, chairSeatId: 'chair-claude', markdown: '# v1', whatCouldChange: '', versionNote: 'v1', draftHash: 'sha256:d1', dispositions: [], createdAt: iso(10_000) };
    const critiquing = makeCouncil({
      status: 'critiquing', drafts: [draft1],
      assignments: [mkAsgn('p-claude', 'critiquing', 'completed'), mkAsgn('p-openai', 'critiquing', 'active'), mkAsgn('p-gemini', 'critiquing', 'active'), mkAsgn('p-grok', 'critiquing', 'active')],
    });
    expect(getLiveStageNarration(critiquing, seats)).toMatchObject({ headline: 'Cross-Checking for Blind Spots', progressLabel: '3 of 4 peers critiquing Draft v1' });
    expect(getLiveStageNarration(makeCouncil({ status: 'revising', drafts: [draft1] }), seats)).toMatchObject({ headline: 'Revising with Peer Feedback', progressLabel: 'Chair revising Draft v2' });
  });

  it('renders BlindChoreography SSR with narration, timer pills, vendor themes, chair card, and hides former chairs', () => {
    const council = makeCouncil({
      assignments: [
        mkAsgn('p-claude', 'round1_blind', 'active', { createdAt: new Date(Date.now() - 14_000).toISOString() }),
        mkAsgn('p-openai', 'round1_blind', 'completed', { completedAt: iso(19_000) }),
      ],
      contributions: [mkProp('p-openai', 'openai', 'gpt-5.4', true, { createdAt: iso(19_000) })],
    });
    const html = renderToStaticMarkup(React.createElement(BlindChoreography, { council, onUnseal: async () => {} }));
    expect(html).toContain('Models Thinking Independently');
    expect(html).toContain('1 of 4 models sealed');
    expect(html).toContain('19s');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('var(--vendor-anthropic)');
    expect(html).toContain('var(--vendor-xai)');

    const synthWithFormerChair = makeCouncil({
      status: 'synthesizing',
      chairSeatId: 'chair-claude',
      seats: [
        { seatId: 'chair-claude', displayName: 'Active Chair', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
        { seatId: 'old-chair', displayName: 'Retained Former Chair', vendor: 'google', modelId: 'gemini-2.5-pro', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
        { seatId: 'p-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-5.4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      ],
      drafts: [{ version: 1, councilId: 'CI-TH-1', briefRevision: 1, chairSeatId: 'old-chair', markdown: '# v1', whatCouldChange: '', versionNote: 'v1', draftHash: 'sha256:old', dispositions: [], createdAt: iso(0) }],
      assignments: [mkAsgn('chair-claude', 'synthesizing', 'active', { createdAt: new Date(Date.now() - 8_000).toISOString() })],
    });
    const synthHtml = renderToStaticMarkup(React.createElement(BlindChoreography, { council: synthWithFormerChair, onUnseal: async () => {} }));
    expect(synthHtml).toContain('Active Chair');
    expect(synthHtml).toContain('Synthesizing');
    expect(synthHtml).not.toContain('Retained Former Chair');
  });

  it('applies unseal-reveal to unsealed proposals and never leaks sealed vendor or body in BlindProposalsView', () => {
    const council = makeCouncil({
      contributions: [
        mkProp('p-claude', 'anthropic', 'claude-sonnet-4-6', true, { summary: 'SECRET_SEALED_SUMMARY', body: 'SECRET_SEALED_BODY' }),
        mkProp('p-openai', 'openai', 'gpt-5.4', false, { summary: 'Recommend Postgres', body: 'Use Postgres for durability.' }),
      ],
    });
    const html = renderToStaticMarkup(React.createElement(BlindProposalsView, { council, imageUris: new Map(), ownerKey: '', onBlindVote: async () => {} }));
    expect(html).toContain('class="card unseal-reveal"');
    expect(html).toContain('Proposal A');
    expect(html).toContain('Proposal B');
    expect(html).toContain('Use Postgres for durability.');
    expect(html).toContain('border-top:3px solid var(--border-strong)');
    for (const leaked of ['SECRET_SEALED_BODY', 'SECRET_SEALED_SUMMARY', 'claude-sonnet-4-6', 'anthropic', 'var(--vendor-anthropic)', 'var(--vendor-openai)']) {
      expect(html).not.toContain(leaked);
    }
  });
});
