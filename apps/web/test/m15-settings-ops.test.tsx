import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { scanSensitiveData } from '@councilit/shared/pii';
import {
  buildMcpClientConfigs,
  hasVersionDrift,
  LOCAL_DOCTOR_COMMAND,
  McpSetupCards,
  normalizeSemver,
  RUNNER_UPGRADE_COMMAND,
  VersionDriftBanner,
} from '../src/components/McpSetupCards';

describe('M15.2 Settings Ops: Version Drift & 1-Click MCP Client Setup', () => {
  it('detects Hub vs Runner version drift cleanly across semver formats and nullish inputs', () => {
    expect(normalizeSemver('v0.5.0')).toBe('0.5.0');
    expect(normalizeSemver('  V0.5.0  ')).toBe('0.5.0');
    expect(normalizeSemver('')).toBeNull();
    expect(normalizeSemver('   ')).toBeNull();
    expect(normalizeSemver(null)).toBeNull();

    expect(hasVersionDrift('0.5.0', 'v0.5.0')).toBe(false);
    expect(hasVersionDrift('v0.5.0', '0.5.0')).toBe(false);
    expect(hasVersionDrift('0.5.0', '0.4.1')).toBe(true);
    expect(hasVersionDrift('0.5.0', 'v0.4.1')).toBe(true);
    expect(hasVersionDrift('0.5.0', null)).toBe(false);
    expect(hasVersionDrift('0.5.0', '')).toBe(false);
    expect(hasVersionDrift(null, '0.4.1')).toBe(false);
    expect(hasVersionDrift('', '0.4.1')).toBe(false);
  });

  it('renders VersionDriftBanner only when runner is online and drifted, with copyable upgrade command', () => {
    const driftedHtml = renderToStaticMarkup(
      React.createElement(VersionDriftBanner, {
        hubVersion: '0.5.0',
        runnerVersion: '0.4.1',
        runnerOnline: true,
      }),
    );
    expect(driftedHtml).toContain('Local Runner Version Drift Detected');
    expect(driftedHtml).toContain('Hub v0.5.0 vs Runner v0.4.1');
    expect(driftedHtml).toContain('Copy Upgrade Command');
    expect(driftedHtml).toContain('git pull &amp;&amp; npm run build');
    expect(driftedHtml).toContain('councilit-runner doctor');
    expect(RUNNER_UPGRADE_COMMAND).toBe('git pull && npm run build');

    const alignedHtml = renderToStaticMarkup(
      React.createElement(VersionDriftBanner, {
        hubVersion: '0.5.0',
        runnerVersion: 'v0.5.0',
        runnerOnline: true,
      }),
    );
    expect(alignedHtml).toBe('');

    const offlineHtml = renderToStaticMarkup(
      React.createElement(VersionDriftBanner, {
        hubVersion: '0.5.0',
        runnerVersion: '0.4.1',
        runnerOnline: false,
        runnerVersionDrift: true,
      }),
    );
    expect(offlineHtml).toBe('');
  });

  it('renders all 6 MCP client setup cards, canonical endpoint, copy buttons, and onboarding checklist with zero secret leaks', () => {
    const endpoint = 'https://mcp.councilit.ai/mcp';
    const configs = buildMcpClientConfigs(endpoint);
    expect(configs.map((c) => c.name)).toEqual([
      'Claude',
      'ChatGPT',
      'Gemini',
      'Codex',
      'T3 Code',
      'Devin',
    ]);

    const html = renderToStaticMarkup(
      React.createElement(McpSetupCards, {
        mcpEndpointUrl: endpoint,
        authActive: true,
        hasHostedProvider: true,
        runnerOnline: false,
        workspaceLabel: 'Personal',
      }),
    );

    for (const clientName of ['Claude', 'ChatGPT', 'Gemini', 'Codex', 'T3 Code', 'Devin']) {
      expect(html).toContain(clientName);
    }
    expect(html).toContain(endpoint);
    expect(html).toContain('OAuth 2.1');
    expect(html).toContain('CLI / Bearer');
    expect(html).toContain('--bearer-token-env-var COUNCIL_OWNER_TOKEN');
    expect(html).toContain('Copy');
    expect(html).toContain('&lt;YOUR_SEAT_OR_OWNER_TOKEN&gt;');
    expect(html).toContain('First-Council Onboarding Checklist');
    expect(html).toContain('Ready for First Council');
    expect(html).toContain(LOCAL_DOCTOR_COMMAND);
    expect(html).toContain('Hosted cloud providers configured');

    // Ensure setup snippets contain zero real secret patterns.
    const allSnippets = configs.map((c) => `${c.name}: ${c.note} ${c.snippet}`).join('\n');
    expect(scanSensitiveData(allSnippets)).toEqual([]);
  });

  it('reflects setup-in-progress state when auth or compute is missing', () => {
    const html = renderToStaticMarkup(
      React.createElement(McpSetupCards, {
        mcpEndpointUrl: 'https://hub.example.com/mcp',
        authActive: false,
        hasHostedProvider: false,
        runnerOnline: false,
        workspaceLabel: 'Personal',
      }),
    );
    expect(html).toContain('Setup in Progress');
    expect(html).toContain('Action needed');
    expect(html).toContain('https://hub.example.com/mcp');
  });
});
