import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { redactSensitiveData, scanSensitiveData } from '@councilit/shared/pii';
import { AdminAccessModal } from '../src/components/AdminAccessModal';
import { BootstrapWizard } from '../src/components/BootstrapWizard';
import { buildSeats, getHostedGatewayNote, pickDefaultOllamaModels, validateLocalOllamaSlug } from '../src/components/composerConfig';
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
  });
});
