import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MAX_HOSTED_CLOUD_BUDGET_CAP_USD } from '@councilit/shared';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MAIL_FROM_ADDRESS, resolveMailFromAddress } from '../src/mail.js';
import { HUB_VERSION } from '../src/mcp.js';
import { RUNNER_VERSION } from '../../runner/src/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

// Standard OS / runtime / CI variables that do not belong in .env.example.
const IGNORED_ENV_VARS = new Set([
  'CI',
  'GITHUB_OUTPUT',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'LANG',
  'NO_PROXY',
  'PATH',
  'SHELL',
  'TERM',
  'TMPDIR',
  'TZ',
  'USER',
  'VITEST',
]);

describe('Repository Hygiene Guardrails', () => {
  it('resolves unified MAIL_FROM_ADDRESS with empty-string fallback', () => {
    expect(resolveMailFromAddress(undefined, '', '   ')).toBe(DEFAULT_MAIL_FROM_ADDRESS);
    expect(resolveMailFromAddress('', '  Team <ops@example.com>  ')).toBe('Team <ops@example.com>');
    expect(resolveMailFromAddress('Custom <a@example.com>', 'Fallback <b@example.com>')).toBe('Custom <a@example.com>');
  });

  it('keeps all workspace package.json versions aligned with RUNNER_VERSION', () => {
    const manifests = [
      'package.json',
      'packages/shared/package.json',
      'apps/hub/package.json',
      'apps/web/package.json',
      'apps/runner/package.json',
    ];
    const versions = manifests.map((rel) => {
      const parsed = JSON.parse(readFileSync(join(REPO_ROOT, rel), 'utf8')) as { version: string };
      return { rel, version: parsed.version };
    });
    const rootVersion = versions[0].version;
    for (const entry of versions) {
      expect(entry.version, `${entry.rel} version drift`).toBe(rootVersion);
    }
    expect(RUNNER_VERSION).toBe(rootVersion);
    expect(HUB_VERSION).toBe(rootVersion);

    const mcpSource = readFileSync(join(REPO_ROOT, 'apps/hub/src/mcp.ts'), 'utf8');
    const hubFallbackMatch = mcpSource.match(
      /export const HUB_VERSION = \(\(\) => \{[\s\S]*?return ['"]([^'"]+)['"];\s*\}\)\(\);/,
    );
    expect(hubFallbackMatch?.[1], 'HUB_VERSION literal fallback in apps/hub/src/mcp.ts').toBe(rootVersion);

    const runnerSource = readFileSync(join(REPO_ROOT, 'apps/runner/src/index.ts'), 'utf8');
    const runnerFallbackMatch = runnerSource.match(
      /function readPackageVersion\(\): string \{[\s\S]*?return ['"]([^'"]+)['"];\s*\}\s*\n\s*export const RUNNER_VERSION = readPackageVersion\(\);/,
    );
    expect(runnerFallbackMatch?.[1], 'RUNNER_VERSION literal fallback in apps/runner/src/index.ts').toBe(rootVersion);
  });

  it('keeps MAX_HOSTED_CLOUD_BUDGET_CAP_USD ($50.00) consistent across docs and .env.example', () => {
    expect(MAX_HOSTED_CLOUD_BUDGET_CAP_USD).toBe(50);

    const agentsMd = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toMatch(/hard max\s+`?\$50(?:\.00)?`?/i);
    expect(agentsMd).not.toMatch(/\$20(?:\.00)?/);

    const readmeMd = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
    expect(readmeMd).toMatch(/`?\$50\/day`?[^\n]*HOSTED_DAILY_SPEND_CAP_USD/i);
    expect(readmeMd).not.toMatch(/\$20(?:\.00)?/);

    const securityMd = readFileSync(join(REPO_ROOT, 'docs/SECURITY.md'), 'utf8');
    expect(securityMd).toMatch(/max\s+`?\$50(?:\.00)?`?/i);
    expect(securityMd).not.toMatch(/\$20(?:\.00)?/);

    const envExample = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8');
    expect(envExample).toMatch(/hard max\s+\$50(?:\.00)?\/council/i);
    expect(envExample).not.toMatch(/\$20(?:\.00)?/);

    const architectureMd = readFileSync(join(REPO_ROOT, 'docs/architecture.md'), 'utf8');
    expect(architectureMd).toMatch(/hard max\s+`?\$50(?:\.00)?`?/i);
    // Strip the archival Milestone 2 section (which records the historical $20.00/council cap before M12.3 raised it to $50).
    const activeArchitecture = architectureMd.replace(
      /### Milestone 2:[\s\S]*?(?=### Milestone 3:)/,
      '',
    );
    expect(activeArchitecture).not.toMatch(
      /(?:hard\s+max|per-council\s+cap|up\s+to)\s+`?\$20(?:\.00)?`?(?:\/council)?/i,
    );
    expect(activeArchitecture).not.toMatch(/\$20(?:\.00)?\/council/i);
  });

  it('uses deterministic npm ci with package-lock.json in Dockerfile', () => {
    const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/^COPY\s+[^\r\n]*\bpackage\.json\b/m);
    expect(dockerfile).toMatch(/^COPY\s+[^\r\n]*\bpackage-lock\.json\b/m);
    expect(dockerfile).toMatch(/^RUN\s+[^\r\n]*\bnpm\s+ci\b/m);
    expect(dockerfile).not.toMatch(/\bnpm\s+(?:install|i)(?:\s|$)/);
  });

  it('keeps every built Vite JS chunk under Vite 500 kB warning limit when dist/assets exists', () => {
    const assetsDir = join(REPO_ROOT, 'apps/web/dist/assets');
    if (!existsSync(assetsDir)) return;

    const VITE_CHUNK_LIMIT_BYTES = 500_000;
    const jsAssets = readdirSync(assetsDir).filter((name) => name.endsWith('.js'));
    expect(jsAssets.length).toBeGreaterThan(0);

    const oversized: string[] = [];
    for (const file of jsAssets) {
      const bytes = statSync(join(assetsDir, file)).size;
      if (bytes >= VITE_CHUNK_LIMIT_BYTES) {
        oversized.push(`${file} (${bytes} bytes)`);
      }
    }
    expect(oversized).toEqual([]);
  });

  it('defines every CSS custom property referenced in apps/web/src', () => {
    const stylesCss = readFileSync(join(REPO_ROOT, 'apps/web/src/styles.css'), 'utf8');
    const defined = new Set<string>();
    for (const m of stylesCss.matchAll(/(--[a-z0-9-]+)\s*:/g)) {
      defined.add(m[1]);
    }
    const webFiles = execFileSync('git', ['ls-files', 'apps/web/src'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split(/\r?\n/)
      .filter((f) => /\.(css|ts|tsx)$/.test(f));
    const missing: string[] = [];
    for (const rel of webFiles) {
      const text = readFileSync(join(REPO_ROOT, rel), 'utf8');
      for (const m of text.matchAll(/var\((--[a-z0-9-]+)\)/g)) {
        if (!defined.has(m[1])) missing.push(`${m[1]} (${rel})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('documents every static process.env.<VAR> reference in .env.example', () => {
    const dotEnv = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8');
    const documented = new Set<string>();
    for (const line of dotEnv.split(/\r?\n/)) {
      const m = line.match(/^[# ]*([A-Z][A-Z0-9_]+)=/);
      if (m) documented.add(m[1]);
    }

    const trackedSrc = execFileSync(
      'git',
      ['ls-files', 'apps/hub/src', 'apps/runner/src', 'apps/web/src', 'packages/shared/src'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
      .split(/\r?\n/)
      .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));

    const missing: string[] = [];
    for (const rel of trackedSrc) {
      const text = readFileSync(join(REPO_ROOT, rel), 'utf8');
      for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) {
        const key = m[1];
        if (!IGNORED_ENV_VARS.has(key) && !documented.has(key)) {
          missing.push(`${key} (${rel})`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('blocks accidental local user paths in tracked source and documentation', () => {
    const tracked = execFileSync(
      'git',
      ['ls-files', 'README.md', 'AGENTS.md', 'docs', 'apps', 'packages', 'scripts', '.env.example'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
      .split(/\r?\n/)
      .filter((f) => Boolean(f) && !f.endsWith('.png') && !f.endsWith('.jpg') && !f.endsWith('repo-hygiene.test.ts'));

    const violations: string[] = [];
    const localPathRe = /(?:\/Users\/[A-Za-z0-9._-]+|C:\\Users\\[A-Za-z0-9._-]+)/;
    for (const rel of tracked) {
      const text = readFileSync(join(REPO_ROOT, rel), 'utf8');
      if (localPathRe.test(text)) violations.push(rel);
    }
    expect(violations).toEqual([]);
  });
});
