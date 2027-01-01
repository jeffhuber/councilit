import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { Council } from '@councilit/shared';
import { DemoShowcaseView } from '../src/components/DemoShowcaseView';
import { InspectorDrawer } from '../src/components/InspectorDrawer';
import { PENDING_EVIDENCE_STORAGE_KEY } from '../src/components/LandingView';
import { clearPendingEvidence, NewCouncilComposer, readPendingEvidence } from '../src/components/NewCouncilComposer';

const TS = '2026-12-23T00:00:00.000Z';

function makeFourVendorCouncil(overrides: Partial<Council> = {}): Council {
  return {
    id: 'CI-M14-2A2', workspaceId: 'personal', projectId: null, title: 'Four-Vendor Deliberation',
    problem: 'Evaluate architecture options.', category: 'strategy', dataClass: 'personal_nonsensitive',
    mode: 'live', status: 'accepted', paused: false, round: 2, maxRounds: 2, quorumCount: 3,
    budgetCapUsd: 10, briefRevision: 1, constraints: [], evaluationCriteria: [], criteriaLocked: true,
    chairSeatId: 'seat-claude',
    seats: [
      { seatId: 'seat-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
      { seatId: 'seat-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-5.4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      { seatId: 'seat-gemini', displayName: 'Gemini', vendor: 'google', modelId: 'gemini-3-flash-preview', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      { seatId: 'seat-grok', displayName: 'Grok', vendor: 'xai', modelId: 'grok-4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
    ],
    assignments: [], contributions: [], drafts: [], findings: [], signOffs: {}, ownerQueue: [],
    handoffTrace: [
      { id: 'tr-1', councilId: 'CI-M14-2A2', seatId: 'seat-openai', round: 1, stage: 'proposal', detail: 'Submitted OpenAI analysis', createdAt: TS },
    ],
    attachments: [], seatCursors: {}, seatMetrics: {},
    evaluations: [{
      id: 'ev-1', councilId: 'CI-M14-2A2', seatId: 'seat-grok', vendor: 'xai', modelId: 'grok-4',
      category: 'strategy', evaluatorType: 'cross_vendor_rubric', judgeModelId: 'claude-sonnet-4-6',
      scores: { accuracy: 9, alpha: 8.5, critique: 8.8, discipline: 9.1, overall: 8.9 },
      notes: 'Sharp risk check.', createdAt: TS,
    }],
    anonMap: { 'seat-claude': 'Proposal A', 'seat-openai': 'Proposal B', 'seat-gemini': 'Proposal C', 'seat-grok': 'Proposal D' },
    nextCursor: 2, createdAt: TS, updatedAt: TS,
    ...overrides,
  };
}

const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

afterEach(() => {
  if (originalSessionStorage) Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
  else delete (globalThis as Record<string, unknown>).sessionStorage;
});

function installMockSessionStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    },
  });
  return store;
}

describe('M14.2a-2 Unified Vendor Colors & Landing Evidence Handoff', () => {
  it('renders unified Claude/OpenAI/Gemini/Grok vendor badges in unsealed InspectorDrawer SSR', () => {
    const html = renderToStaticMarkup(React.createElement(InspectorDrawer, {
      council: makeFourVendorCouncil(), projects: [], onMoveProject: async () => {}, onClose: () => {},
    }));
    for (const s of [
      'vendor-badge', 'vendor-dot',
      'data-vendor="anthropic"', 'data-vendor="openai"', 'data-vendor="google"', 'data-vendor="xai"',
      'var(--vendor-anthropic)', 'var(--vendor-openai)', 'var(--vendor-google)', 'var(--vendor-xai)',
      'Anthropic', 'OpenAI', 'Google', 'xAI',
      'claude-sonnet-4-6', 'gpt-5.4', 'gemini-3-flash-preview', 'grok-4',
    ]) expect(html).toContain(s);
  });

  it('strictly preserves blind masking in InspectorDrawer when Round 1 contributions are sealed', () => {
    const sealed = makeFourVendorCouncil({
      status: 'round1_blind', round: 1,
      contributions: [{
        id: 'c1', councilId: 'CI-M14-2A2', assignmentId: 'a1', seatId: 'seat-openai', vendor: 'openai',
        modelId: 'gpt-5.4', round: 1, briefRevision: 1, kind: 'proposal', summary: 'Secret',
        body: 'Secret body', contentHash: 'sha256:1111', sealed: true, stale: false, findings: [], createdAt: TS, cursor: 1,
      }],
      ownerQueue: [{
        id: 'q1', councilId: 'CI-M14-2A2', seatId: 'seat-grok', question: 'Clarify timeline?',
        actionType: 'clarification', status: 'open', createdAt: TS,
      }],
    });
    const html = renderToStaticMarkup(React.createElement(InspectorDrawer, {
      council: sealed, projects: [], onMoveProject: async () => {}, onClose: () => {},
    }));
    for (const s of ['Blind R1', 'Proposal B', 'Proposal C', 'Proposal D', 'Blind until unseal', 'Sealed']) expect(html).toContain(s);
    for (const forbidden of [
      'Claude', 'OpenAI', 'Gemini', 'Grok', 'Anthropic', 'Google', 'xAI',
      'seat-claude', 'seat-openai', 'seat-gemini', 'seat-grok',
      'claude-sonnet-4-6', 'gpt-5.4', 'gemini-3-flash-preview', 'grok-4',
      '--vendor-anthropic', '--vendor-openai', '--vendor-google', '--vendor-xai',
      'vendor-badge', 'vendor-dot', 'Submitted OpenAI analysis',
    ]) expect(html).not.toContain(forbidden);
  });

  it('renders DemoShowcaseView cleanly in SSR both empty and with unified vendor badges', () => {
    expect(renderToStaticMarkup(React.createElement(DemoShowcaseView))).toContain('Loading Council It Interactive Demo');
    const loadedHtml = renderToStaticMarkup(React.createElement(DemoShowcaseView, {
      initialData: {
        councils: [makeFourVendorCouncil()],
        leaderboard: [],
        roiSummary: {
          totalCouncils: 1, acceptedCouncils: 1, totalSpendUsd: 0.08, avgSpendPerCouncilUsd: 0.08,
          totalP0P1Findings: 1, acceptedP0P1Findings: 1, retroTotal: 0, retroHeldUp: 0, retroMixed: 0, retroReversed: 0,
        },
      },
    }));
    for (const s of [
      'Demo council panel vendors', 'vendor-badge', 'vendor-dot',
      'data-vendor="anthropic"', 'data-vendor="openai"', 'data-vendor="google"', 'data-vendor="xai"',
      'Claude · Chair', 'OpenAI', 'Gemini', 'Grok',
    ]) expect(loadedHtml).toContain(s);
  });

  it('renders NewCouncilComposer cleanly in Node SSR and surfaces/clears staged landing evidence handoff', () => {
    const props = { workspace: 'personal' as const, ownerKey: '', projects: [], defaultProjectId: null, capabilities: null, onCreate: async () => {} };
    const ssrNoStorage = renderToStaticMarkup(React.createElement(NewCouncilComposer, props));
    expect(ssrNoStorage).toContain('What decision are you weighing?');
    expect(ssrNoStorage).not.toContain('Staged landing evidence handoff');
    expect(readPendingEvidence()).toEqual([]);

    const store = installMockSessionStorage({
      [PENDING_EVIDENCE_STORAGE_KEY]: JSON.stringify([
        { name: 'roof-bid.pdf', sizeBytes: 245_760, mimeType: 'application/pdf', note: '' },
        { name: 'photo.jpg', sizeBytes: 2_097_152, mimeType: 'image/jpeg', note: '' },
        { name: 'ignored.exe', sizeBytes: 100, mimeType: 'application/octet-stream', note: '' },
      ]),
    });
    expect(readPendingEvidence()).toHaveLength(2);
    const withHandoff = renderToStaticMarkup(React.createElement(NewCouncilComposer, props));
    for (const s of [
      'Staged landing evidence handoff',
      'Re-select the 2 files you staged before sign-in to attach them securely:',
      'roof-bid.pdf', '240 KB', 'photo.jpg', '2.0 MB', 'Select Files', 'Dismiss',
    ]) expect(withHandoff).toContain(s);
    expect(withHandoff).not.toContain('ignored.exe');

    clearPendingEvidence();
    expect(store.has(PENDING_EVIDENCE_STORAGE_KEY)).toBe(false);
    expect(readPendingEvidence()).toEqual([]);
  });
});
