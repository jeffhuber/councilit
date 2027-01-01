import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { redactSensitiveData, scanSensitiveData } from '@councilit/shared/pii';
import { AdminAccessModal } from '../src/components/AdminAccessModal';
import { AdminInvitesCard } from '../src/components/AdminInvitesCard';
import { BlindChoreography } from '../src/components/BlindChoreography';
import { BootstrapWizard } from '../src/components/BootstrapWizard';
import { buildSeats, getHostedGatewayNote, pickDefaultOllamaModels, validateLocalOllamaSlug } from '../src/components/composerConfig';
import { DecisionCanvas } from '../src/components/DecisionCanvas';
import { LandingView } from '../src/components/LandingView';
import { deriveDecisionTitle, NewCouncilComposer } from '../src/components/NewCouncilComposer';
import { formatWorkspaceLabel, Sidebar } from '../src/components/Sidebar';

const WEB_SRC_DIR = resolve(import.meta.dirname, '../src');

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full);
  }
  return out;
}

describe('War Room Web UI Smoke & Browser-Safety Tests', () => {
  it('enforces browser-safe imports across apps/web/src (zero node:* or value imports from @councilit/shared root)', () => {
    const violations: string[] = [];
    for (const file of listTsFiles(WEB_SRC_DIR)) {
      const text = readFileSync(file, 'utf8');
      if (/from\s+['"]node:/.test(text)) violations.push(`node builtin import in ${file}`);
      for (const m of text.matchAll(/import\s+(?!type\b)[^;]*\s+from\s+['"]@councilit\/shared['"]/g)) {
        violations.push(`non-type @councilit/shared root import in ${file}: ${m[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('formats dynamic workspace slugs cleanly and renders neutral labels in Sidebar', () => {
    expect(formatWorkspaceLabel('personal')).toBe('Personal');
    expect(formatWorkspaceLabel('product_eng')).toBe('Product Eng');

    const html = renderToStaticMarkup(
      React.createElement(Sidebar, {
        collapsed: false,
        onToggleCollapse: () => {},
        workspace: 'product_eng',
        allowedWorkspaces: ['personal', 'product_eng'],
        onChangeWorkspace: () => {},
        projects: [],
        activeProjectId: null,
        onSelectProject: () => {},
        onCreateProject: async () => {},
        onDeleteProject: async () => {},
        councils: [],
        selectedCouncilId: null,
        activeView: 'composer',
        onSelectCouncil: () => {},
        onNewCouncil: () => {},
        onOpenAnalytics: () => {},
        onOpenSettings: () => {},
        onOpenCmdK: () => {},
        runnerOnline: true,
        theme: 'light',
        onToggleTheme: () => {},
        userEmail: 'owner@example.com',
        isAdmin: true,
        onOpenAccess: () => {},
        onSignOut: () => {},
      }),
    );
    expect(html).toContain('Personal');
    expect(html).toContain('Product Eng');
    expect(html).not.toContain('Jeff');
    expect(html).not.toContain('Triatomic');
  });

  it('hides archived councils from the default Sidebar list and shows the Archived toggle', () => {
    const baseCouncil = {
      workspaceId: 'personal',
      projectId: null,
      problem: 'Test problem statement',
      category: 'general',
      dataClass: 'personal_nonsensitive',
      mode: 'live',
      status: 'accepted',
      paused: false,
      round: 1,
      maxRounds: 3,
      quorumCount: 1,
      budgetCapUsd: 5,
      briefRevision: 1,
      constraints: [],
      evaluationCriteria: [],
      chairSeatId: 'chair-1',
      seats: [],
      assignments: [],
      contributions: [],
      drafts: [],
      findings: [],
      signOffs: {},
      ownerQueue: [],
      handoffTrace: [],
      attachments: [],
      seatCursors: {},
      seatMetrics: {},
      evaluations: [],
      anonMap: {},
      nextCursor: 1,
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    } as const;

    const html = renderToStaticMarkup(
      React.createElement(Sidebar, {
        collapsed: false,
        onToggleCollapse: () => {},
        workspace: 'personal',
        allowedWorkspaces: ['personal'],
        onChangeWorkspace: () => {},
        projects: [],
        activeProjectId: null,
        onSelectProject: () => {},
        onCreateProject: async () => {},
        onDeleteProject: async () => {},
        councils: [
          { ...baseCouncil, id: 'CI-ACTIVE', title: 'Live Decision', archived: false, archivedAt: null },
          { ...baseCouncil, id: 'CI-ARCHIVED', title: 'Old Test Run', archived: true, archivedAt: '2026-12-23T01:00:00.000Z' },
        ],
        selectedCouncilId: 'CI-ACTIVE',
        activeView: 'council',
        onSelectCouncil: () => {},
        onToggleArchive: async () => {},
        onNewCouncil: () => {},
        onOpenAnalytics: () => {},
        onOpenSettings: () => {},
        onOpenCmdK: () => {},
        runnerOnline: true,
        theme: 'light',
        onToggleTheme: () => {},
        userEmail: 'owner@example.com',
        onSignOut: () => {},
      }),
    );

    expect(html).toContain('Live Decision');
    expect(html).not.toContain('Old Test Run');
    expect(html).toContain('Archived (1)');
    expect(html).toContain('Archive Live Decision');
  });

  it('renders Owner Bootstrap Wizard with secret claim form and gateway source status', () => {
    const html = renderToStaticMarkup(
      React.createElement(BootstrapWizard, {
        capabilities: {
          needsBootstrap: true,
          hostedProviders: { anthropic: true, openai: true, google: true },
          hostedProviderSources: { anthropic: 'vercel_ai_gateway', openai: 'vercel_ai_gateway', google: 'direct' },
        },
        onComplete: () => {},
        onSwitchToSignIn: () => {},
      }),
    );
    expect(html).toContain('Claim Hub Ownership');
    expect(html).toContain('COUNCIL_MASTER_SECRET');
    expect(html).toContain('Vercel AI Gateway');
  });

  it('renders AdminAccessModal with dynamic workspace management controls', () => {
    const html = renderToStaticMarkup(
      React.createElement(AdminAccessModal, {
        open: true,
        onClose: () => {},
        authHeaders: {},
        currentUserEmail: 'owner@example.com',
      }),
    );
    expect(html).toContain('People &amp; Workspace Access');
    expect(html).toContain('Add Workspace');
    expect(html).toContain('Can finalize / accept drafts:');
    expect(html).toContain('Personal');
    expect(html).not.toContain('Triatomic');
  });

  it('detects and redacts sensitive secrets in browser-safe @councilit/shared/pii', () => {
    const fakeKey = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
    const text = `Rotate key ${fakeKey} before release.`;
    const matches = scanSensitiveData(text);
    expect(matches.length).toBeGreaterThan(0);
    const { redacted, count } = redactSensitiveData(text);
    expect(count).toBe(1);
    expect(redacted).not.toContain(fakeKey);
  });

  it('validates offline Ollama slugs, picks diverse families, and builds composer seat presets safely', () => {
    expect(validateLocalOllamaSlug('qwen2.5:14b')).toBeNull();
    expect(validateLocalOllamaSlug('llama3.3:cloud')).toContain('not allowed');
    expect(validateLocalOllamaSlug('default')).toContain('concrete');
    expect(pickDefaultOllamaModels(['qwen2.5:7b', 'qwen2.5:14b', 'llama3.3:70b', 'mistral:cloud'])).toEqual([
      'qwen2.5:7b',
      'llama3.3:70b',
    ]);
    expect(getHostedGatewayNote({ anthropic: 'vercel_ai_gateway', openai: 'openrouter', google: 'direct' })).toBe(
      'Routed via Vercel AI Gateway & OpenRouter',
    );
    const offline = buildSeats('offline_ollama', { ollamaModels: ['qwen2.5:14b', 'llama3.3:70b'], ollamaChairModel: 'llama3.3:70b' });
    expect(offline).toMatchObject({ chairSeatId: 'ollama-chair', allowPaidCloudSeats: false, budgetCapUsd: 0 });
    expect(offline.seats.map((s) => s.seatId)).toEqual(['ollama-chair', 'ollama-1', 'ollama-2']);
    const hosted = buildSeats('hosted_cloud', { hostedProviders: { anthropic: false, openai: true, google: true } });
    expect(hosted.seats[0]?.vendor).toBe('openai');
    expect(hosted.seats.map((s) => s.seatId)).toEqual(['hub-chair', 'cloud-openai', 'cloud-gemini']);
    const xaiOnly = buildSeats('hosted_cloud', { hostedProviders: { anthropic: false, openai: false, google: false }, xaiAutoEnabled: true, xaiModel: 'grok-4' });
    expect(xaiOnly.seats[0]).toMatchObject({ seatId: 'hub-chair', vendor: 'xai', modelId: 'grok-4' });
    expect(xaiOnly.seats.map((s) => s.seatId)).toEqual(['hub-chair', 'cloud-grok']);
    const runner = buildSeats('local_runner', { runnerChairChoice: 'claude-code' });
    expect(runner).toMatchObject({ chairSeatId: 'claude-chair', allowPaidCloudSeats: false, budgetCapUsd: 0 });
  });

  it('renders actionable Chair blocker banner with recovery buttons in DecisionCanvas', () => {
    const stalled = {
      id: 'CI-STALL-UI', workspaceId: 'personal', title: 'Stalled Council', problem: 'Chair blocked.',
      category: 'general', dataClass: 'internal', mode: 'full', status: 'degraded', paused: false,
      round: 1, maxRounds: 2, quorumCount: 2, budgetCapUsd: 0, briefRevision: 1, constraints: [],
      evaluationCriteria: [], criteriaLocked: true, chairSeatId: 'devin-council-bot',
      seats: [{ seatId: 'devin-council-bot', displayName: 'Devin', vendor: 'cognition', modelId: 'devin-bot', wakeMode: 'push_devin_api', role: 'chair', leaseSeconds: 900 }],
      assignments: [{ id: 'asgn_1', councilId: 'CI-STALL-UI', seatId: 'devin-council-bot', round: 1, phase: 'synthesizing', briefRevision: 1, draftHash: null, attemptId: 'att_1', status: 'timed_out', leaseExpiresAt: new Date(0).toISOString(), createdAt: new Date(0).toISOString() }],
      contributions: [], drafts: [], findings: [], signOffs: {}, ownerQueue: [], handoffTrace: [],
      seatMetrics: {}, evaluations: [], seatCursors: {}, anonMap: {}, nextCursor: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } as Parameters<typeof DecisionCanvas>[0]['council'];
    const html = renderToStaticMarkup(
      React.createElement(DecisionCanvas, {
        council: stalled,
        ownerKey: '',
        isAdmin: true,
        canSwitchToHubChair: true,
        diagnostics: {
          blockerCode: 'TOKEN_ROOM_MISMATCH',
          blockerDetail: 'Chair token is bound to another council.',
          blockerRemediation: 'Issue a workspace-scoped Chair token or switch Chair.',
          assuranceLevel: 'advisory_insufficient_quorum',
          relayedContributionCount: 4,
          handoffCount: 1,
        },
        subTab: 'canvas',
        selectedDraftIdx: null,
        onSelectDraftIdx: () => {},
        onChangeSubTab: () => {},
        onUnseal: async () => {},
        onBlindVote: async () => {},
        onVerifyCrux: async () => {},
        onRecordRetro: async () => {},
        onRecoverChair: async () => {},
      }),
    );
    expect(html).toContain('TOKEN_ROOM_MISMATCH');
    expect(html).toContain('Retry Chair Assignment');
    expect(html).toContain('Switch to Built-in Hub Chair');

    const budgetHtml = renderToStaticMarkup(
      React.createElement(DecisionCanvas, {
        council: { ...stalled, allowPaidCloudSeats: true, budgetCapUsd: 10 } as never,
        ownerKey: '',
        isAdmin: true,
        canSwitchToHubChair: true,
        diagnostics: {
          blockerCode: 'BUDGET_EXCEEDED',
          blockerDetail: 'Requires $7.11 reserve, only $5.49 remains.',
          budgetShortfall: { seatId: 'hub-chair', spentUsd: 4.51, requiredReservationUsd: 7.11, budgetCapUsd: 10, remainingHeadroomUsd: 5.49, shortfallUsd: 1.62, recommendedBudgetCapUsd: 11.62, exceedsHardMaxCap: false },
          assuranceLevel: 'advisory_insufficient_quorum',
          relayedContributionCount: 0,
          handoffCount: 0,
        },
        subTab: 'canvas',
        selectedDraftIdx: null,
        onSelectDraftIdx: () => {},
        onChangeSubTab: () => {},
        onUnseal: async () => {},
        onBlindVote: async () => {},
        onVerifyCrux: async () => {},
        onRecordRetro: async () => {},
        onRecoverChair: async () => {},
      }),
    );
    expect(budgetHtml).toContain('BUDGET_EXCEEDED');
    expect(budgetHtml).toContain('Raise Cap to $11.62 &amp; Retry Chair');

    const formerChairHtml = renderToStaticMarkup(
      React.createElement(BlindChoreography, {
        council: {
          ...stalled,
          status: 'synthesizing',
          chairSeatId: 'claude-chair',
          seats: [
            { seatId: 'claude-chair', displayName: 'Claude Chair', vendor: 'anthropic', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 900 },
            { seatId: 'hub-chair', displayName: 'Former Hub Chair', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
            { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
          ],
          drafts: [{ version: 1, councilId: 'CI-STALL-UI', briefRevision: 1, chairSeatId: 'hub-chair', markdown: '# v1', whatCouldChange: 'x', versionNote: 'v1', draftHash: 'sha256:1', dispositions: [], createdAt: new Date().toISOString() }],
          assignments: [{ id: 'asgn_p1', councilId: 'CI-STALL-UI', seatId: 'openai-cloud', round: 1, phase: 'round1_blind', briefRevision: 1, draftHash: null, attemptId: 'att_p1', status: 'completed', leaseExpiresAt: new Date(0).toISOString(), createdAt: new Date(0).toISOString() }],
        } as never,
        onUnseal: async () => {},
      }),
    );
    expect(formerChairHtml).toContain('OpenAI');
    expect(formerChairHtml).not.toContain('Former Hub Chair');
    expect(html).toContain('4 relayed contribution(s), 1 Chair handoff(s)');
  });

  it('renders consumer LandingView with invite banner and tucked-away admin token toggle', () => {
    const landingHtml = renderToStaticMarkup(
      React.createElement(LandingView, {
        googleSignInEnabled: true,
        magicLinkEnabled: true,
        needsBootstrap: false,
        inviteCode: 'ci_inv_1234567890abcdef1234',
        invitePreview: { valid: true, label: 'Early Beta', maxCouncils: 20, creditCapUsd: 20, remainingUses: 1 },
        magicEmail: '',
        magicBusy: false,
        magicNotice: null,
        ownerKey: '',
        showKeyLogin: false,
        onMagicEmailChange: () => {},
        onMagicSubmit: () => {},
        onOwnerKeyChange: () => {},
        onToggleKeyLogin: () => {},
        onOpenBootstrap: () => {},
      }),
    );
    expect(landingHtml).toContain('Get independent second opinions before you decide.');
    expect(landingHtml).toContain('Beta Invite Active');
    expect(landingHtml).toContain('20 free councils');
    expect(landingHtml).toContain('/auth/google/start?invite=ci_inv_1234567890abcdef1234');
    expect(landingHtml).toContain('Admin / CLI token');
  });

  it('renders 1-box Simple Mode composer with quota pill and plain-English BlindChoreography', () => {
    expect(deriveDecisionTitle('Should we buy a hybrid SUV? Compare 4-year cost and reliability.')).toBe('Should we buy a hybrid SUV?');
    expect(deriveDecisionTitle('Go')).toBe('New Decision');
    const composerHtml = renderToStaticMarkup(
      React.createElement(NewCouncilComposer, {
        workspace: 'u_123456abcdef',
        ownerKey: '',
        projects: [],
        defaultProjectId: null,
        capabilities: {
          runnerOnline: false,
          hostedProviders: { anthropic: true, openai: true, google: true },
          defaultModels: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-5.4', google: 'gemini-3-flash-preview' },
          effectiveModels: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-5.4', google: 'gemini-3-flash-preview' },
        },
        powerUserMode: false,
        initialDraft: 'Should I refinance now or wait 6 months?',
        quota: { maxCouncils: 20, councilsUsed: 3, creditCapUsd: 20, spendUsd: 0.45, perCouncilCapUsd: 2 },
        onCreate: async () => {},
      }),
    );
    expect(composerHtml).toContain('17 of 20 free beta councils remaining');
    expect(composerHtml).toContain('Should I refinance now or wait 6 months?');
    expect(composerHtml).not.toContain('Panel Fleet');
    expect(composerHtml).not.toContain('Local Runner');
    expect(composerHtml).not.toContain('Hard $10.00 cap');

    const blindCouncil = {
      id: 'CI-BLIND', workspaceId: 'u_123456abcdef', title: 'Refinance', problem: 'Wait?',
      category: 'general', dataClass: 'personal_nonsensitive', mode: 'full', status: 'round1_blind', paused: false,
      round: 1, maxRounds: 2, quorumCount: 2, budgetCapUsd: 2, briefRevision: 1, constraints: [],
      evaluationCriteria: [], criteriaLocked: true, chairSeatId: 'chair',
      seats: [
        { seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'hosted_cloud', role: 'chair', leaseSeconds: 300 },
        { seatId: 'p1', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'hosted_cloud', role: 'proposer', leaseSeconds: 300 },
      ],
      assignments: [], contributions: [], drafts: [], findings: [], signOffs: {}, ownerQueue: [], handoffTrace: [],
      seatMetrics: {}, evaluations: [], seatCursors: {}, anonMap: {}, nextCursor: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } as Parameters<typeof BlindChoreography>[0]['council'];
    const choreoHtml = renderToStaticMarkup(React.createElement(BlindChoreography, { council: blindCouncil, onUnseal: async () => {} }));
    expect(choreoHtml).toContain('Models Thinking Independently');
  });

  it('hides workspace switcher and runner chrome in Simple Mode and renders AdminInvitesCard', () => {
    const simpleSidebar = renderToStaticMarkup(
      React.createElement(Sidebar, {
        collapsed: false, onToggleCollapse: () => {}, workspace: 'u_123456abcdef', allowedWorkspaces: ['u_123456abcdef'],
        onChangeWorkspace: () => {}, projects: [], activeProjectId: null, onSelectProject: () => {},
        onCreateProject: async () => {}, onDeleteProject: async () => {}, councils: [], selectedCouncilId: null,
        activeView: 'composer', onSelectCouncil: () => {}, onNewCouncil: () => {}, onOpenAnalytics: () => {},
        onOpenSettings: () => {}, onOpenCmdK: () => {}, runnerOnline: true, theme: 'light', onToggleTheme: () => {},
        userEmail: 'beta@example.com', powerUserMode: false, onSignOut: () => {},
      }),
    );
    expect(simpleSidebar).not.toContain('aria-label="Workspace"');
    expect(simpleSidebar).not.toContain('Model Leaderboard');
    expect(simpleSidebar).not.toContain('Runner online');
    expect(simpleSidebar).toContain('Settings');
    expect(simpleSidebar).not.toContain('Settings &amp; Diagnostics');

    const powerSidebar = renderToStaticMarkup(
      React.createElement(Sidebar, {
        collapsed: false, onToggleCollapse: () => {}, workspace: 'personal', allowedWorkspaces: ['personal'],
        onChangeWorkspace: () => {}, projects: [], activeProjectId: null, onSelectProject: () => {},
        onCreateProject: async () => {}, onDeleteProject: async () => {}, councils: [], selectedCouncilId: null,
        activeView: 'composer', onSelectCouncil: () => {}, onNewCouncil: () => {}, onOpenAnalytics: () => {},
        onOpenSettings: () => {}, onOpenCmdK: () => {}, runnerOnline: true, theme: 'light', onToggleTheme: () => {},
        userEmail: 'owner@example.com', powerUserMode: true, onSignOut: () => {},
      }),
    );
    expect(powerSidebar).toContain('Local Runner online');
    expect(powerSidebar).not.toContain('Mac Runner online');

    const invitesHtml = renderToStaticMarkup(React.createElement(AdminInvitesCard, { authHeaders: {} }));
    expect(invitesHtml).toContain('Beta Invite Links');
    expect(invitesHtml).toContain('Create Link');
  });
});
