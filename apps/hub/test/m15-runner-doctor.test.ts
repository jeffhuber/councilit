import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';
import { runRunnerDoctor, type RunnerDoctorDeps } from '../../runner/src/doctor.js';
import type { PairedRunnerConfig } from '../../runner/src/pair.js';

const FAKE_RUNNER_TOKEN = 'ci_runner_super_secret_token_do_not_leak';
const FAKE_CLAUDE_TOKEN = 'sk-ant-oat01-super-secret-claude-token';
const FAKE_OPENAI_KEY = 'sk-live-secret-api-key-do-not-leak';
const VALID_CODEX_AUTH = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'codex_secret_tok' } });
const API_KEY_CODEX_AUTH = JSON.stringify({ auth_mode: 'api_key', OPENAI_API_KEY: FAKE_OPENAI_KEY });
const SAMPLE_PAIRED: PairedRunnerConfig = {
  hubWsUrl: 'wss://mcp.councilit.ai/ws/runner', hubHttpUrl: 'https://mcp.councilit.ai', workspaceId: 'personal',
  runnerToken: FAKE_RUNNER_TOKEN, tokenId: 'tok_abc123', label: 'Studio Mac', pairedAt: '2026-01-01T00:00:00.000Z',
};

function makeDeps(overrides: Partial<RunnerDoctorDeps> = {}): { deps: RunnerDoctorDeps; output: string[] } {
  const output: string[] = [];
  return {
    output,
    deps: {
      env: { PATH: '/usr/bin' }, nodeVersion: '22.14.0', runnerVersion: '0.5.0', platform: 'darwin',
      configPath: '/tmp/fake-councilit/runner.json', fileExists: () => true, statMode: () => 0o600,
      readTextFile: () => null, loadPairedConfig: () => SAMPLE_PAIRED,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'councilit-hub', schemaVersion: '15' }), {
        status: 200, headers: { 'Content-Type': 'application/json', 'X-Council-It-Version': '0.5.0' },
      }),
      probeCapabilities: async () => ({ claude: true, agy: true, codex: false, ollama: true, ollamaModels: ['qwen2.5:14b', 'llama3.2:latest'] }),
      writeStdout: (line) => output.push(line),
      ...overrides,
    },
  };
}

describe('Milestone 15.2 councilit-runner doctor', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });
  const chk = (r: Awaited<ReturnType<typeof runRunnerDoctor>>, id: string) => r.checks.find((c) => c.id === id);

  it('passes healthy paired runner, emits JSON without secret leaks, and rejects removed --hub override', async () => {
    const healthy = makeDeps();
    const rOk = await runRunnerDoctor([], healthy.deps);
    expect(rOk.ok && rOk.exitCode === 0 && rOk.checks.every((c) => c.status === 'pass')).toBe(true);
    expect(healthy.output.join('\n')).toContain('Result: OK');
    expect(healthy.output.join('\n')).toContain('qwen2.5:14b');
    expect(healthy.output.join('\n')).not.toContain(FAKE_RUNNER_TOKEN);

    const jsonRun = makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_WS_URL: 'wss://mcp.councilit.ai/ws/runner' },
      fileExists: () => false, loadPairedConfig: () => null,
    });
    const rJson = await runRunnerDoctor(['--json'], jsonRun.deps);
    expect(rJson.ok && rJson.hubHttpUrl === 'https://mcp.councilit.ai').toBe(true);
    expect(JSON.parse(jsonRun.output[0]!)).toEqual(rJson);
    expect(jsonRun.output[0]).not.toContain(FAKE_RUNNER_TOKEN);
    await expect(runRunnerDoctor(['--hub', 'https://other.example.com'], jsonRun.deps)).rejects.toThrow(/Unknown option: --hub/);
    await expect(runRunnerDoctor(['--config', '/tmp/other.json'], jsonRun.deps)).rejects.toThrow(/Unknown option: --config/);
  });

  it('detects Hub/runner version drift against the real Hub /health endpoint', async () => {
    hub = createHubApp({ store: new MemoryCouncilStore(), publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const port = (hub.server.address() as AddressInfo).port;
    const report = await runRunnerDoctor([], makeDeps({
      runnerVersion: '0.4.0',
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_WS_URL: `ws://127.0.0.1:${port}/ws/runner` },
      fileExists: () => false, loadPairedConfig: () => null, fetchImpl: fetch,
    }).deps);
    expect(report.ok && report.exitCode === 0).toBe(true);
    expect(chk(report, 'hub_health')?.status).toBe('warn');
    expect(chk(report, 'hub_health')?.summary).toContain('version drift');
  });

  it('fails closed on malformed Hub /health, mismatched overrides, invalid WS/workspace, and Ollama errors', async () => {
    expect(chk(await runRunnerDoctor([], makeDeps({ fetchImpl: async () => new Response('{"status":"ok"}', { status: 200 }) }).deps), 'hub_health')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ env: { PATH: '/usr/bin', COUNCIL_HUB_WS_URL: 'wss://other.example.com/ws/runner' } }).deps), 'credentials')?.status).toBe('fail');

    const rEnvPrecedence = await runRunnerDoctor([], makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN },
      loadPairedConfig: () => ({ ...SAMPLE_PAIRED, workspaceId: 'work', hubHttpUrl: 'https://paired.example.com' }),
    }).deps);
    expect([rEnvPrecedence.workspaceId, rEnvPrecedence.hubHttpUrl]).toEqual(['personal', 'http://localhost:8787']);

    expect(chk(await runRunnerDoctor([], makeDeps({ env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: '   ' } }).deps), 'credentials')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_HTTP_URL: 'https://mcp.councilit.ai', COUNCIL_HUB_WS_URL: 'wss://mcp.councilit.ai/ws/runner/' },
    }).deps), 'hub_health')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_HTTP_URL: 'http://localhost:8787', COUNCIL_HUB_WS_URL: 'wss://localhost:8787/ws/runner' },
    }).deps), 'hub_health')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_RUNNER_WORKSPACE: 'bad-slug' } }).deps), 'workspace_isolation')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ env: { PATH: '/usr/bin', COUNCIL_OLLAMA_HOST: '' }, isExecutable: () => true }).deps), 'ollama')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ probeCapabilities: async () => ({ claude: true, agy: false, codex: false, ollama: false, ollamaModels: [] }) }).deps), 'ollama')?.status).toBe('warn');

    let probed = false;
    const rRemoteOllama = await runRunnerDoctor([], makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_OLLAMA_HOST: 'http://192.168.1.50:11434' }, isExecutable: (b) => b === 'claude',
      probeCapabilities: async () => { probed = true; return { claude: true, agy: false, codex: false, ollama: true, ollamaModels: [] }; },
    }).deps);
    expect(probed).toBe(false);
    expect(chk(rRemoteOllama, 'ollama')?.status).toBe('fail');
  });

  it('warns on insecure permissions and fails on missing creds, unreachable Hub, and plaintext remote http://', async () => {
    const perm = makeDeps({ statMode: () => 0o644 });
    const rPerm = await runRunnerDoctor([], perm.deps);
    expect(rPerm.exitCode).toBe(0);
    expect(chk(rPerm, 'credentials')?.status).toBe('warn');
    expect(chk(rPerm, 'credentials')?.detail).toContain('chmod 600');
    expect(perm.output.join('\n')).not.toContain(FAKE_RUNNER_TOKEN);

    expect(chk(await runRunnerDoctor([], makeDeps({ fileExists: () => false, loadPairedConfig: () => null }).deps), 'credentials')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }).deps), 'hub_health')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_WS_URL: 'ws://mcp.councilit.ai/ws/runner' },
    }).deps), 'hub_health')?.summary).toMatch(/plaintext http:\/\//i);
  });

  it('validates per-CLI workspace isolation and Codex subscription auth.json without leaking secrets', async () => {
    const workPaired = () => ({ ...SAMPLE_PAIRED, workspaceId: 'work' });
    const withCodex = async () => ({ claude: true, agy: true, codex: true, ollama: true, ollamaModels: ['qwen2.5:14b'] });

    const rNode = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
      loadPairedConfig: workPaired, nodeVersion: '20.18.0',
      probeCapabilities: async () => ({ claude: false, agy: false, codex: false, ollama: false, ollamaModels: [] }),
    }).deps);
    expect([rNode.exitCode, chk(rNode, 'node_runtime')?.status, chk(rNode, 'workspace_isolation')?.status]).toEqual([1, 'fail', 'warn']);

    const workEnv = { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN_WORK: FAKE_CLAUDE_TOKEN, COUNCIL_CLI_HOME_WORK: '/tmp/work-home' };
    const rMissingAuth = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
      env: { ...workEnv, CODEX_HOME_WORK: '/tmp/work-codex' }, loadPairedConfig: workPaired, probeCapabilities: withCodex, readTextFile: () => null,
    }).deps);
    expect([chk(rMissingAuth, 'workspace_isolation')?.status, chk(rMissingAuth, 'workspace_isolation')?.summary]).toEqual(['warn', expect.stringContaining('codex')]);

    for (const badAuth of [API_KEY_CODEX_AUTH, '{"tokens":{}}', '{"tokens":[]}']) {
      const badRun = makeDeps({ env: workEnv, loadPairedConfig: workPaired, probeCapabilities: withCodex, readTextFile: (p) => (p === '/tmp/work-home/.codex/auth.json' ? badAuth : null) });
      expect(chk(await runRunnerDoctor(['--workspace', 'work'], badRun.deps), 'workspace_isolation')?.status).toBe('warn');
      expect(badRun.output.join('\n')).not.toContain(FAKE_OPENAI_KEY);
    }
    const rSharedHome = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
      env: { ...workEnv, HOME: '/tmp/personal-home', COUNCIL_CLI_HOME_FAMILY: '/tmp/work-home/' },
      loadPairedConfig: workPaired, probeCapabilities: withCodex, readTextFile: (p) => (p === '/tmp/work-home/.codex/auth.json' ? VALID_CODEX_AUTH : null),
    }).deps);
    expect(chk(rSharedHome, 'workspace_isolation')?.status).toBe('warn');
    expect(chk(rSharedHome, 'workspace_isolation')?.summary).toContain('shared with another workspace');

    const validRun = makeDeps({ env: workEnv, loadPairedConfig: workPaired, probeCapabilities: withCodex, readTextFile: (p) => (p === '/tmp/work-home/.codex/auth.json' ? VALID_CODEX_AUTH : null) });
    const rValid = await runRunnerDoctor(['--workspace', 'work', '--json'], validRun.deps);
    expect(rValid.ok && chk(rValid, 'workspace_isolation')?.status === 'pass').toBe(true);
    expect(validRun.output.join('\n')).not.toContain(FAKE_CLAUDE_TOKEN);
    expect(validRun.output.join('\n')).not.toContain('codex_secret_tok');

    const rPersonalCodex = await runRunnerDoctor([], makeDeps({
      env: { PATH: '/usr/bin', HOME: '/tmp/personal-home', COUNCIL_CLI_HOME_WORK: '/tmp/personal-home' }, probeCapabilities: withCodex, readTextFile: () => null,
    }).deps);
    expect([chk(rPersonalCodex, 'workspace_isolation')?.status, chk(rPersonalCodex, 'workspace_isolation')?.summary]).toEqual(['warn', expect.stringContaining('shared with another workspace')]);

    // Symlinked credential home pointing at personal HOME must warn
    const tmp = mkdtempSync(join(tmpdir(), 'ci-doc-sym-'));
    try {
      const linkHome = join(tmp, 'work-link');
      symlinkSync(tmp, linkHome);
      const rSym = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
        env: { ...workEnv, HOME: tmp, COUNCIL_CLI_HOME_WORK: linkHome }, loadPairedConfig: workPaired, probeCapabilities: withCodex,
        readTextFile: (p) => (p === join(linkHome, '.codex', 'auth.json') ? VALID_CODEX_AUTH : null),
      }).deps);
      expect(chk(rSym, 'workspace_isolation')?.status).toBe('warn');
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});
