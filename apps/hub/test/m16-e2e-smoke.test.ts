import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertE2eWebDistBuilt, assertLoopbackOnlyUrl, DEFAULT_E2E_TIMEOUT_MS, MAX_E2E_TIMEOUT_MS,
  MIN_E2E_TIMEOUT_MS, parseE2eSmokeArgs, runAuthenticatedApiLifecycle, startEphemeralE2eHub, SYNTHETIC_OWNER_EMAIL,
} from '../../../scripts/e2e-smoke.js';

describe('Milestone 16.1d: Synthetic-only Authenticated E2E Safety Net', () => {
  it('parses CLI flags, clamps timeout, and strictly refuses remote target flags', () => {
    expect(parseE2eSmokeArgs([])).toEqual({ outDir: null, timeoutMs: DEFAULT_E2E_TIMEOUT_MS, help: false });
    expect(parseE2eSmokeArgs(['--out-dir', '/tmp/e2e-shots', '--timeout-ms=30000'])).toEqual({ outDir: '/tmp/e2e-shots', timeoutMs: 30_000, help: false });
    expect(parseE2eSmokeArgs(['--timeout-ms', '500']).timeoutMs).toBe(MIN_E2E_TIMEOUT_MS);
    expect(parseE2eSmokeArgs(['--timeout-ms', '999999']).timeoutMs).toBe(MAX_E2E_TIMEOUT_MS);
    expect(parseE2eSmokeArgs(['-h']).help).toBe(true);
    expect(parseE2eSmokeArgs(['--help']).help).toBe(true);
    for (const [argv, re] of [
      [['--help=true'], /does not accept a value/i], [['--out-dir'], /Missing value/i],
      [['--out-dir', '--timeout-ms'], /Missing value/i], [['--timeout-ms', 'abc'], /Invalid --timeout-ms/i],
      [['--base-url', 'https://councilit.ai'], /ephemeral loopback Hub/i],
      [['--allow-remote'], /ephemeral loopback Hub/i], [['--unknown'], /Unknown argument/i],
    ] as const) expect(() => parseE2eSmokeArgs(argv)).toThrow(re);
  });

  it('enforces loopback-only target URLs and verifies built web bundle presence', () => {
    expect(assertLoopbackOnlyUrl('http://127.0.0.1:4321/')).toBe('http://127.0.0.1:4321');
    expect(assertLoopbackOnlyUrl('http://localhost:8787')).toBe('http://localhost:8787');
    expect(assertLoopbackOnlyUrl('http://[::1]:8787/')).toBe('http://[::1]:8787');
    for (const [url, re] of [
      ['', /cannot be empty/i], ['https://councilit.ai', /non-loopback/i], ['http://user:pass@127.0.0.1:8787', /credentials/i],
      ['http://127.0.0.1:8787/api', /without path/i], ['file:///etc/passwd', /Unsupported URL protocol/i],
    ] as const) expect(() => assertLoopbackOnlyUrl(url)).toThrow(re);
    expect(() => assertE2eWebDistBuilt(join(tmpdir(), 'councilit-missing-e2e-dist'))).toThrow(/npm run build/i);
  });

  describe('runAuthenticatedApiLifecycle against unbootstrapped ephemeral Hub', () => {
    let closeHub: (() => Promise<void>) | null = null, baseUrl = '', ownerAdminKey = '';
    beforeAll(async () => {
      const prevWs = process.env.COUNCIL_USER_WORKSPACES;
      process.env.COUNCIL_USER_WORKSPACES = 'ambient@example.test:personal';
      try {
        const booted = await startEphemeralE2eHub({ requireWebDist: false });
        closeHub = () => booted.hub.close(); baseUrl = booted.baseUrl; ownerAdminKey = booted.ownerAdminKey;
      } finally {
        if (prevWs === undefined) delete process.env.COUNCIL_USER_WORKSPACES; else process.env.COUNCIL_USER_WORKSPACES = prevWs;
      }
    });
    afterAll(async () => { await closeHub?.(); });

    it('verifies bootstrap cookie auth, golden path, Evidence Phase B, stale CAS 409, confidential share refusal, and runner-offline diagnostics', async () => {
      const summary = await runAuthenticatedApiLifecycle(baseUrl, ownerAdminKey);
      expect(summary).toMatchObject({
        bootstrapEmail: SYNTHETIC_OWNER_EMAIL, goldenStatus: 'accepted', briefRevisionAfterSteer: 2,
        stalePostRejected: true, staleRecoverStatus: 409, confidentialShareStatus: 403, degradedBlockerCode: 'RUNNER_OFFLINE',
      });
      for (const id of [summary.goldenCouncilId, summary.evidenceCouncilId, summary.confidentialCouncilId, summary.degradedCouncilId]) {
        expect(id).toMatch(/^CI-/);
      }
      expect(summary.goldenDraftHash).toMatch(/^sha256:/);
      expect(summary.exportMarkdownBytes).toBeGreaterThan(80);
      expect(summary.evidenceAttachmentId).toMatch(/^att_/);
      expect(summary.evidenceRevisionAfterReconsider).toBeGreaterThanOrEqual(2);
    });

    it('refuses non-loopback baseUrl even when invoked programmatically', async () => {
      await expect(runAuthenticatedApiLifecycle('https://councilit.ai', ownerAdminKey)).rejects.toThrow(/non-loopback/i);
    });
  });
});
