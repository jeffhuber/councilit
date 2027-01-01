import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HubInstance } from '../src/server.js';
import {
  assertSafeSmokeBaseUrl, CORE_CONSUMER_CHECKS, DEFAULT_TIMEOUT_MS, isAllowedSmokeRequestUrl,
  MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, parseVisualSmokeArgs, sanitizeScreenshotFilename,
  selectCheckTargets, startEphemeralHub,
} from '../../../scripts/visual-smoke.js';

describe('M14.3f: Playwright Visual Smoke Check Helpers & Routes', () => {
  it('parses defaults, flags, clamping, and rejects invalid arguments', () => {
    expect(parseVisualSmokeArgs([])).toEqual({
      baseUrl: null, outDir: null, allowRemote: false, mobileOnly: false, desktopOnly: false, timeoutMs: DEFAULT_TIMEOUT_MS, help: false,
    });
    expect(parseVisualSmokeArgs(['--base-url', 'http://127.0.0.1:8787', '--out-dir=/tmp/smoke-shots', '--allow-remote', '--desktop-only', '--timeout-ms', '22000'])).toEqual({
      baseUrl: 'http://127.0.0.1:8787', outDir: '/tmp/smoke-shots', allowRemote: true, mobileOnly: false, desktopOnly: true, timeoutMs: 22_000, help: false,
    });
    expect(parseVisualSmokeArgs(['--timeout-ms', '500']).timeoutMs).toBe(MIN_TIMEOUT_MS);
    expect(parseVisualSmokeArgs(['--timeout-ms=999999']).timeoutMs).toBe(MAX_TIMEOUT_MS);
    expect(parseVisualSmokeArgs(['--help']).help).toBe(true);

    expect(() => parseVisualSmokeArgs(['--timeout-ms', 'fast'])).toThrow(/Invalid --timeout-ms/);
    expect(() => parseVisualSmokeArgs(['--timeout-ms', '-10'])).toThrow(/Invalid --timeout-ms/);
    expect(() => parseVisualSmokeArgs(['--base-url'])).toThrow(/Missing value/);
    expect(() => parseVisualSmokeArgs(['--out-dir', '--mobile-only'])).toThrow(/Missing value/);
    expect(() => parseVisualSmokeArgs(['--mobile-only', '--desktop-only'])).toThrow(/Cannot combine/);
    expect(() => parseVisualSmokeArgs(['--allow-remote=true'])).toThrow(/does not accept a value/);
    expect(() => parseVisualSmokeArgs(['--unknown-flag'])).toThrow(/Unknown argument/);
  });

  it('enforces loopback-only SSRF safety on base URLs and redirect/request URLs', () => {
    expect(assertSafeSmokeBaseUrl('http://127.0.0.1:8787/', false)).toBe('http://127.0.0.1:8787');
    expect(assertSafeSmokeBaseUrl('http://localhost:5173', false)).toBe('http://localhost:5173');
    expect(assertSafeSmokeBaseUrl('http://[::1]:8787/', false)).toBe('http://[::1]:8787');
    expect(() => assertSafeSmokeBaseUrl('https://councilit.ai', false)).toThrow(/non-loopback/i);
    expect(assertSafeSmokeBaseUrl('https://councilit.ai/', true)).toBe('https://councilit.ai');
    expect(() => assertSafeSmokeBaseUrl('file:///etc/passwd', true)).toThrow(/Unsupported URL protocol/i);
    expect(() => assertSafeSmokeBaseUrl('javascript:alert(1)', true)).toThrow(/Unsupported URL protocol/i);
    expect(() => assertSafeSmokeBaseUrl('http://user:pass@127.0.0.1:8787', false)).toThrow(/credentials/i);
    expect(() => assertSafeSmokeBaseUrl('http://user:supersecret@bad host:8787', false)).not.toThrow(/supersecret/);
    expect(() => assertSafeSmokeBaseUrl('http://127.0.0.1:8787/?foo=bar', false)).toThrow(/query parameters/i);

    expect(isAllowedSmokeRequestUrl('http://127.0.0.1:8787/demo', false, true)).toBe(true);
    expect(isAllowedSmokeRequestUrl('https://evil.example/phish', false, true)).toBe(false);
    expect(isAllowedSmokeRequestUrl('https://councilit.ai/demo', true, true)).toBe(true);
    expect(isAllowedSmokeRequestUrl('data:image/png;base64,AA==', false, false)).toBe(true);
    expect(isAllowedSmokeRequestUrl('data:text/html,<script>', false, true)).toBe(false);
  });

  it('defines core consumer checks, viewport filters, and safe screenshot names', () => {
    expect(CORE_CONSUMER_CHECKS.map((c) => c.id)).toEqual(['landing', 'demo', 'privacy', 'terms']);
    expect(selectCheckTargets({ desktopOnly: false, mobileOnly: false })).toHaveLength(6);
    expect(selectCheckTargets({ desktopOnly: true, mobileOnly: false }).every((t) => t.viewport === 'desktop')).toBe(true);
    expect(selectCheckTargets({ desktopOnly: false, mobileOnly: true }).every((t) => t.viewport === 'mobile')).toBe(true);
    expect(sanitizeScreenshotFilename('landing', 'desktop')).toBe('landing-desktop.png');
    expect(sanitizeScreenshotFilename('../demo', 'mobile')).toBe('demo-mobile.png');
  });

  describe('startEphemeralHub visual smoke routes', () => {
    let tmpRoot: string, hub: HubInstance, baseUrl: string;
    beforeAll(async () => {
      tmpRoot = mkdtempSync(join(tmpdir(), 'councilit-visual-smoke-'));
      mkdirSync(join(tmpRoot, 'apps', 'web', 'dist'), { recursive: true });
      writeFileSync(join(tmpRoot, 'apps', 'web', 'dist', 'index.html'), '<!doctype html><html><body>ok</body></html>');
      ({ hub, baseUrl } = await startEphemeralHub(tmpRoot));
    });
    afterAll(async () => { await hub.close(); rmSync(tmpRoot, { recursive: true, force: true }); });

    it('boots pre-bootstrapped so / renders LandingView and serves core routes with HTTP 200', async () => {
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      expect(((await healthRes.json()) as { ok?: boolean }).ok).toBe(true);

      const authMe = (await (await fetch(`${baseUrl}/auth/me`)).json()) as { authenticated: boolean; needsBootstrap: boolean };
      expect(authMe).toMatchObject({ authenticated: false, needsBootstrap: false });
      const caps = (await (await fetch(`${baseUrl}/api/capabilities`)).json()) as { needsBootstrap: boolean };
      expect(caps.needsBootstrap).toBe(false);

      const demoRes = await fetch(`${baseUrl}/api/demo/councils`);
      expect(demoRes.status).toBe(200);
      expect(((await demoRes.json()) as { councils: unknown[] }).councils.length).toBeGreaterThanOrEqual(3);

      expect((await fetch(`${baseUrl}/privacy`)).status).toBe(200);
      expect((await fetch(`${baseUrl}/terms`)).status).toBe(200);
      if (existsSync(resolve(import.meta.dirname, '../../web/dist/index.html'))) {
        const landingRes = await fetch(`${baseUrl}/`);
        expect(landingRes.status).toBe(200);
        expect(await landingRes.text()).toContain('<div id="root">');
      }
    });

    it('fails with a clear build hint when apps/web/dist/index.html is missing', async () => {
      await expect(startEphemeralHub(join(tmpdir(), 'councilit-missing-dist-check'))).rejects.toThrow(/npm run build/i);
    });
  });
});
