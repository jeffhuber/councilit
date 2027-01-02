import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Council } from '@councilit/shared';
import { DecisionCanvas } from '../src/components/DecisionCanvas';
import { NewCouncilComposer } from '../src/components/NewCouncilComposer';
import type { CapabilitiesInfo } from '../src/components/composerConfig';

const BASE_CAPS: CapabilitiesInfo = {
  googleSignInEnabled: true,
  runnerOnline: false,
  hostedProviders: { anthropic: true, openai: true, google: true },
  hostedSpendLimits: { workspaceDailyCapUsd: 25, globalDailyCapUsd: 50, globalDailyCapReached: false },
};

function makeCouncil(overrides: Partial<Council> = {}): Council {
  const now = '2027-01-02T09:00:00.000Z';
  return {
    id: 'CI-M16-TRUST', workspaceId: 'u_beta01', title: 'Trust UX Council', problem: 'Evaluate options safely.',
    category: 'general', dataClass: 'personal_nonsensitive', mode: 'full', status: 'synthesizing', paused: false,
    round: 1, maxRounds: 2, quorumCount: 2, budgetCapUsd: 2, allowPaidCloudSeats: true, briefRevision: 1,
    constraints: [], evaluationCriteria: [], criteriaLocked: true, chairSeatId: 'hub-chair',
    seats: [
      { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
      { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-5.4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
    ],
    assignments: [], contributions: [], drafts: [], findings: [], signOffs: {}, ownerQueue: [], handoffTrace: [],
    attachments: [], seatMetrics: {}, evaluations: [], seatCursors: {}, anonMap: {}, nextCursor: 1,
    createdAt: now, updatedAt: now, ...overrides,
  };
}

const noopCanvasProps = {
  ownerKey: '', subTab: 'canvas' as const, selectedDraftIdx: null,
  onSelectDraftIdx: () => {}, onChangeSubTab: () => {}, onUnseal: async () => {},
  onBlindVote: async () => {}, onVerifyCrux: async () => {}, onRecordRetro: async () => {},
};

describe('M16.2b Trust, PII Disclosure, Spend Fairness & Runner Status UX', () => {
  it('renders pre-upload visual/scanned-PDF PII disclosure and Simple Mode quota pill with remaining credit', () => {
    const html = renderToStaticMarkup(React.createElement(NewCouncilComposer, {
      workspace: 'u_cleanbeta01', ownerKey: '', projects: [], defaultProjectId: null, capabilities: BASE_CAPS, powerUserMode: false,
      quota: { maxCouncils: 20, councilsUsed: 3, creditCapUsd: 20, spendUsd: 0.45, perCouncilCapUsd: 2 }, onCreate: async () => {},
    }));
    expect(html).toContain('Text and extracted PDF text are scanned for secrets/PII before sending. Images and non-text/scanned PDF layers are not OCR-scanned.');
    expect(html).toContain('17 of 20 free beta councils remaining · $19.55 credit left');
    for (const forbidden of ['Local Runner', 'MCP', 'BYOO', 'Jeff', 'Triatomic']) expect(html).not.toContain(forbidden);
  });

  it('shows calm hosted-paused notice when globalDailyCapReached is true and keeps Power User local seats unblocked', () => {
    const pausedCaps: CapabilitiesInfo = { ...BASE_CAPS, hostedSpendLimits: { workspaceDailyCapUsd: 25, globalDailyCapUsd: 50, globalDailyCapReached: true } };
    const simplePausedHtml = renderToStaticMarkup(React.createElement(NewCouncilComposer, {
      workspace: 'u_cleanbeta01', ownerKey: '', projects: [], defaultProjectId: null, capabilities: pausedCaps, powerUserMode: false,
      quota: { maxCouncils: 20, councilsUsed: 1, creditCapUsd: 20, spendUsd: 1, perCouncilCapUsd: 2 }, onCreate: async () => {},
    }));
    expect(simplePausedHtml).toContain('Hosted cloud models are paused for today');
    expect(simplePausedHtml).toContain('shared daily spend safety limit ($50.00/day)');
    expect(simplePausedHtml).toContain('Hosted Models Paused');
    expect(simplePausedHtml).toContain('disabled=""');
    expect(simplePausedHtml).not.toContain('Local Runner');
    expect(simplePausedHtml).not.toContain('MCP');

    const powerLocalHtml = renderToStaticMarkup(React.createElement(NewCouncilComposer, {
      workspace: 'personal', ownerKey: '', projects: [], defaultProjectId: null,
      capabilities: { ...pausedCaps, runnerOnline: true, runnerStatus: { online: true } }, powerUserMode: true, onCreate: async () => {},
    }));
    expect(powerLocalHtml).not.toContain('Hosted cloud models are paused for today');
    expect(powerLocalHtml).toContain('Convene Council');
  });

  it('surfaces plain-English recovery guidance for workspace_daily_cap and daily_cap limits in DecisionCanvas', () => {
    const wsCapCouncil = makeCouncil({
      handoffTrace: [{ id: 'tr_ws', councilId: 'CI-M16-TRUST', seatId: 'cloud-openai', round: 1, stage: 'skipped', detail: 'Hosted seat skipped: Workspace 24-hour hosted spend limit ($25.00) reached.', createdAt: '2027-01-02T09:10:00.000Z' }],
    });
    const wsCapHtml = renderToStaticMarkup(React.createElement(DecisionCanvas, { ...noopCanvasProps, council: wsCapCouncil }));
    expect(wsCapHtml).toContain('Workspace 24h Hosted Spend Cap Reached');
    expect(wsCapHtml).toContain('isolated 24-hour hosted cloud spend limit');
    expect(wsCapHtml).toContain('Other workspaces are unaffected');

    const globalCapCouncil = makeCouncil({
      handoffTrace: [{ id: 'tr_gl', councilId: 'CI-M16-TRUST', seatId: 'hub-chair', round: 1, stage: 'skipped', detail: 'Built-in Hub Chair skipped: Global Hub daily hosted spend cap ($50.00) reached.', createdAt: '2027-01-02T09:12:00.000Z' }],
    });
    const globalCapHtml = renderToStaticMarkup(React.createElement(DecisionCanvas, { ...noopCanvasProps, council: globalCapCouncil }));
    expect(globalCapHtml).toContain('Shared Hub Daily Spend Cap Reached');
    expect(globalCapHtml).toContain('shared 24-hour spend safety limit');
  });

  it('displays actionable Local Runner offline/online status, heartbeat timestamp, and recovery actions', () => {
    const runnerCouncil = makeCouncil({
      allowPaidCloudSeats: false, budgetCapUsd: 0, chairSeatId: 'claude-chair',
      seats: [
        { seatId: 'claude-chair', displayName: 'Claude Chair', vendor: 'anthropic', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 600 },
        { seatId: 'codex', displayName: 'Codex', vendor: 'openai', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
      ],
      assignments: [{ id: 'asgn_1', councilId: 'CI-M16-TRUST', seatId: 'claude-chair', round: 1, phase: 'synthesizing', briefRevision: 1, draftHash: null, attemptId: 'att_1', status: 'active', leaseExpiresAt: '2027-01-02T10:00:00.000Z', createdAt: '2027-01-02T09:00:00.000Z' }],
    });

    const offlineHtml = renderToStaticMarkup(React.createElement(DecisionCanvas, {
      ...noopCanvasProps, council: runnerCouncil, isAdmin: true, canSwitchToHubChair: true, runnerOnline: false,
      runnerStatus: { online: false, hostname: 'studio-mac.local', lastSeenAt: '2027-01-02T09:30:00.000Z' }, onRecoverChair: async () => {},
    }));
    expect(offlineHtml).toContain('Local Runner Offline');
    expect(offlineHtml).toContain('Last heartbeat: 2027-01-02 09:30 UTC');
    expect(offlineHtml).toContain('councilit-runner doctor');
    expect(offlineHtml).toContain('Retry Chair Assignment');
    expect(offlineHtml).toContain('Switch to Built-in Hub Chair');

    const blockerOfflineHtml = renderToStaticMarkup(React.createElement(DecisionCanvas, {
      ...noopCanvasProps, council: { ...runnerCouncil, status: 'degraded' }, isAdmin: true, canSwitchToHubChair: true,
      runnerStatus: { online: false, lastSeenAt: '2027-01-02T09:31:00.000Z' },
      diagnostics: { blockerCode: 'RUNNER_OFFLINE', blockerDetail: 'Local runner is offline; Chair cannot execute.', assuranceLevel: 'advisory_insufficient_quorum', relayedContributionCount: 0, handoffCount: 0 },
      onRecoverChair: async () => {},
    }));
    expect(blockerOfflineHtml).toContain('RUNNER_OFFLINE');
    expect(blockerOfflineHtml).toContain('Last heartbeat: 2027-01-02 09:31 UTC');
    expect(blockerOfflineHtml).toContain('councilit-runner doctor');

    const onlineHtml = renderToStaticMarkup(React.createElement(DecisionCanvas, {
      ...noopCanvasProps, council: runnerCouncil, runnerOnline: true,
      runnerStatus: { online: true, hostname: 'studio-mac.local', lastSeenAt: '2027-01-02T09:35:00.000Z' },
    }));
    expect(onlineHtml).toContain('Local Runner Online');
    expect(onlineHtml).toContain('Last heartbeat: 2027-01-02 09:35 UTC');
  });
});
