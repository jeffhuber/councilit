import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const VALID_CODEX_AUTH = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'codex_secret_tok', account_id: 'acct_work' } });
const OTHER_CODEX_AUTH = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'codex_other_tok', account_id: 'acct_other' } });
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
      configPath: '/tmp/fake-councilit/runner.json', fileExists: () => true, dirReadable: () => true, statMode: () => 0o600,
      readTextFile: () => null, loadPairedConfig: () => SAMPLE_PAIRED,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'councilit-hub', schemaVersion: '15' }), {
        status: 200, headers: { 'Content-Type': 'application/json', 'X-Council-It-Version': '0.5.0' },
      }),
      probeWsAuth: async () => ({ ok: true }),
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

  it('passes healthy paired runner, emits JSON without secret leaks, and rejects unknown flags', async () => {
    const healthy = makeDeps();
    const rOk = await runRunnerDoctor([], healthy.deps);
    expect(rOk.ok && rOk.exitCode === 0 && rOk.checks.every((c) => c.status === 'pass')).toBe(true);
    expect(healthy.output.join('\n')).toContain('Result: OK');
    expect(healthy.output.join('\n')).not.toContain(FAKE_RUNNER_TOKEN);

    const jsonRun = makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_WS_URL: 'wss://mcp.councilit.ai/ws/runner' },
      fileExists: () => false, loadPairedConfig: () => null,
    });
    const rJson = await runRunnerDoctor(['--json'], jsonRun.deps);
    expect(rJson.ok && rJson.hubHttpUrl === 'https://mcp.councilit.ai').toBe(true);
    expect(JSON.parse(jsonRun.output[0]!)).toEqual(rJson);
    expect(jsonRun.output[0]).not.toContain(FAKE_RUNNER_TOKEN);
    await expect(runRunnerDoctor(['--hub=https://user:secret_pass@other.example.com'], jsonRun.deps)).rejects.toThrow(/^Unknown option: --hub$/);
    await expect(runRunnerDoctor(['--config', '/tmp/other.json'], jsonRun.deps)).rejects.toThrow(/^Unknown option: --config$/);
  });

  it('verifies live Hub /health version drift and live /ws/runner auth (accepting active and rejecting revoked paired tokens)', async () => {
    hub = createHubApp({ store: new MemoryCouncilStore(), publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const wsUrl = `${baseUrl.replace('http://', 'ws://')}/ws/runner`;
    const authHdr = { Authorization: 'Bearer owner-secret', 'Content-Type': 'application/json' };
    const { code } = (await (await fetch(`${baseUrl}/api/runner/pair-code`, { method: 'POST', headers: authHdr, body: '{}' })).json()) as { code: string };
    const paired = (await (await fetch(`${baseUrl}/api/runner/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, label: 'Doctor Test' }) })).json()) as { runnerToken: string; tokenId: string };
    const pairedCfg: PairedRunnerConfig = { ...SAMPLE_PAIRED, hubHttpUrl: baseUrl, hubWsUrl: wsUrl, runnerToken: paired.runnerToken, tokenId: paired.tokenId };

    const rGood = await runRunnerDoctor([], makeDeps({ runnerVersion: '0.4.0', loadPairedConfig: () => pairedCfg, fetchImpl: fetch, probeWsAuth: undefined }).deps);
    expect([rGood.ok, chk(rGood, 'hub_health')?.status, chk(rGood, 'hub_auth')?.status]).toEqual([true, 'warn', 'pass']);
    expect(chk(rGood, 'hub_health')?.summary).toContain('version drift');

    expect((await fetch(`${baseUrl}/api/runner/tokens/${paired.tokenId}`, { method: 'DELETE', headers: authHdr })).status).toBe(200);
    const rRevoked = await runRunnerDoctor([], makeDeps({ loadPairedConfig: () => pairedCfg, fetchImpl: fetch, probeWsAuth: undefined }).deps);
    expect([rRevoked.ok, rRevoked.exitCode, chk(rRevoked, 'hub_auth')?.status]).toEqual([false, 1, 'fail']);
  });

  it('fails closed on invalid Hub/WS/credentials/Ollama configs without leaking tokens or probing remote Ollama', async () => {
    let wsProbed = false;
    const noProbe = { probeWsAuth: async () => { wsProbed = true; return { ok: true }; } };
    expect(chk(await runRunnerDoctor([], makeDeps({ ...noProbe, fetchImpl: async () => new Response('{"status":"ok"}', { status: 200 }) }).deps), 'hub_health')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ ...noProbe, env: { PATH: '/usr/bin', COUNCIL_HUB_WS_URL: 'wss://other.example.com/ws/runner' } }).deps), 'credentials')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ ...noProbe, env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: '   ' } }).deps), 'credentials')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ ...noProbe, env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_HTTP_URL: 'http://localhost:8787', COUNCIL_HUB_WS_URL: 'wss://localhost:8787/ws/runner' } }).deps), 'hub_health')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ ...noProbe, env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_HTTP_URL: 'https://mcp.councilit.ai/', COUNCIL_HUB_WS_URL: 'wss://mcp.councilit.ai/ws/runner' } }).deps), 'hub_health')?.status).toBe('fail');
    expect(chk(await runRunnerDoctor([], makeDeps({ ...noProbe, env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_WS_URL: 'ws://mcp.councilit.ai/ws/runner' } }).deps), 'hub_health')?.summary).toMatch(/plaintext http:\/\//i);
    expect(wsProbed).toBe(false);
    // Embedded Hub URL path segments must never appear in report output or error summaries
    const pathSecretRun = makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_HTTP_URL: 'https://mcp.councilit.ai/secret-path-token', COUNCIL_HUB_WS_URL: 'wss://mcp.councilit.ai/wrong/ws/runner' },
      fileExists: () => false, loadPairedConfig: () => null,
    });
    const rPath = await runRunnerDoctor([], pathSecretRun.deps);
    expect([rPath.hubHttpUrl, chk(rPath, 'hub_health')?.status]).toEqual(['https://mcp.councilit.ai', 'fail']);
    expect(pathSecretRun.output.join('\n')).not.toContain('secret-path-token');
    expect(chk(await runRunnerDoctor([], makeDeps({ fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'councilit-hub', schemaVersion: '15' }), { status: 200 }) }).deps), 'hub_health')?.status).toBe('warn');

    expect(chk(await runRunnerDoctor([], makeDeps({ env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_RUNNER_WORKSPACE: 'bad-slug' } }).deps), 'workspace_isolation')?.status).toBe('fail');
    let ollamaProbed = false;
    const rRemote = await runRunnerDoctor([], makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_OLLAMA_HOST: 'http://192.168.1.50:11434' }, isExecutable: (b) => b === 'claude',
      probeCapabilities: async () => { ollamaProbed = true; return { claude: true, agy: false, codex: false, ollama: true, ollamaModels: [] }; },
    }).deps);
    expect([ollamaProbed, chk(rRemote, 'ollama')?.status]).toEqual([false, 'fail']);

    const perm = makeDeps({ statMode: () => 0o644 });
    const rPerm = await runRunnerDoctor([], perm.deps);
    expect([rPerm.exitCode, chk(rPerm, 'credentials')?.status]).toEqual([0, 'warn']);
    expect(perm.output.join('\n')).not.toContain(FAKE_RUNNER_TOKEN);
  });

  it('validates Codex auth.json and detects symlinked or copied cross-workspace credential files', async () => {
    const workPaired = () => ({ ...SAMPLE_PAIRED, workspaceId: 'work' });
    const withCodex = async () => ({ claude: true, agy: true, codex: true, ollama: true, ollamaModels: ['qwen2.5:14b'] });
    const workEnv = { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN_WORK: FAKE_CLAUDE_TOKEN, COUNCIL_CLI_HOME_WORK: '/tmp/work-home' };

    for (const badAuth of [null, API_KEY_CODEX_AUTH, '{"tokens":{}}', '{"tokens":[]}']) {
      const badRun = makeDeps({ env: workEnv, loadPairedConfig: workPaired, probeCapabilities: withCodex, readTextFile: (p) => (p === '/tmp/work-home/.codex/auth.json' ? badAuth : null) });
      expect(chk(await runRunnerDoctor(['--workspace', 'work'], badRun.deps), 'workspace_isolation')?.status).toBe('warn');
      expect(badRun.output.join('\n')).not.toContain(FAKE_OPENAI_KEY);
    }

    // Separate directories containing identical copied Codex auth.json must warn (content hash match)
    const rCopied = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
      env: { ...workEnv, CODEX_HOME_WORK: '/tmp/codex-a', CODEX_HOME_FAMILY: '/tmp/codex-b' },
      loadPairedConfig: workPaired, probeCapabilities: withCodex,
      readTextFile: (p) => (p.endsWith('auth.json') ? VALID_CODEX_AUTH : null),
    }).deps);
    expect([chk(rCopied, 'workspace_isolation')?.status, chk(rCopied, 'workspace_isolation')?.summary]).toEqual(['warn', expect.stringContaining('shared with another workspace')]);

    // Separate directories with symlinked auth.json must warn; distinct isolated files pass
    const tmp = mkdtempSync(join(tmpdir(), 'ci-doc-iso-'));
    try {
      const dirA = join(tmp, 'a'), dirB = join(tmp, 'b'), dirC = join(tmp, 'c');
      mkdirSync(dirA); mkdirSync(dirB); mkdirSync(dirC);
      writeFileSync(join(dirA, 'auth.json'), VALID_CODEX_AUTH, { mode: 0o600 });
      symlinkSync(join(dirA, 'auth.json'), join(dirB, 'auth.json'));
      writeFileSync(join(dirC, 'auth.json'), OTHER_CODEX_AUTH, { mode: 0o600 });

      // Distinct readTextFile contents per raw path ensure canonical realpathSync (not content hashing) detects the symlink
      const rSym = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
        env: { ...workEnv, CODEX_HOME_WORK: dirB, CODEX_HOME_FAMILY: dirA },
        loadPairedConfig: workPaired, probeCapabilities: withCodex,
        readTextFile: (p) => (p.startsWith(dirB) ? VALID_CODEX_AUTH : OTHER_CODEX_AUTH),
      }).deps);
      expect(chk(rSym, 'workspace_isolation')?.status).toBe('warn');

      // Symlinked .gemini dir inside separate COUNCIL_CLI_HOME_* and empty COUNCIL_CLI_HOME_PERSONAL fallback must warn
      mkdirSync(join(dirC, '.gemini'));
      symlinkSync(join(dirC, '.gemini'), join(dirA, '.gemini'));
      const rSymGemini = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
        env: { ...workEnv, HOME: dirC, COUNCIL_CLI_HOME_WORK: dirA, CODEX_HOME_WORK: dirA, CODEX_HOME_FAMILY: dirC },
        loadPairedConfig: workPaired, probeCapabilities: withCodex, readTextFile: undefined,
      }).deps);
      expect(chk(rSymGemini, 'workspace_isolation')?.status).toBe('warn');
      const rEmptyPersonalCli = await runRunnerDoctor([], makeDeps({
        env: { PATH: '/usr/bin', HOME: dirC, COUNCIL_CLI_HOME_PERSONAL: '', COUNCIL_CLI_HOME_WORK: dirC },
      }).deps);
      expect(chk(rEmptyPersonalCli, 'workspace_isolation')?.status).toBe('warn');

      const rMissingAgyDir = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
        env: { ...workEnv, HOME: dirC, COUNCIL_CLI_HOME_WORK: join(tmp, 'missing-dir'), CODEX_HOME_WORK: dirA, CODEX_HOME_FAMILY: dirC },
        loadPairedConfig: workPaired, probeCapabilities: withCodex, readTextFile: undefined, dirReadable: undefined,
      }).deps);
      expect(chk(rMissingAgyDir, 'workspace_isolation')?.status).toBe('warn');

      rmSync(join(dirA, '.gemini'), { force: true });
      const validRun = makeDeps({
        env: { ...workEnv, HOME: dirC, COUNCIL_CLI_HOME_PERSONAL: dirB, COUNCIL_CLI_HOME_WORK: dirC, CODEX_HOME_WORK: dirA, CODEX_HOME_FAMILY: dirC },
        loadPairedConfig: workPaired, probeCapabilities: withCodex, readTextFile: undefined, dirReadable: undefined,
      });
      const rValid = await runRunnerDoctor(['--workspace', 'work', '--json'], validRun.deps);
      expect(rValid.ok && chk(rValid, 'workspace_isolation')?.status === 'pass').toBe(true);
      expect(validRun.output.join('\n')).not.toContain(FAKE_CLAUDE_TOKEN);
      expect(validRun.output.join('\n')).not.toContain('codex_secret_tok');
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});
