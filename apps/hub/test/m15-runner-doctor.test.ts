import { describe, expect, it } from 'vitest';
import { runRunnerDoctor, type RunnerDoctorDeps } from '../../runner/src/doctor.js';
import type { PairedRunnerConfig } from '../../runner/src/pair.js';

const FAKE_RUNNER_TOKEN = 'ci_runner_super_secret_token_do_not_leak';
const FAKE_CLAUDE_TOKEN = 'sk-ant-oat01-super-secret-claude-token';

const SAMPLE_PAIRED: PairedRunnerConfig = {
  hubWsUrl: 'wss://mcp.councilit.ai/ws/runner', hubHttpUrl: 'https://mcp.councilit.ai', workspaceId: 'personal',
  runnerToken: FAKE_RUNNER_TOKEN, tokenId: 'tok_abc123', label: 'Studio Mac', pairedAt: '2026-01-01T00:00:00.000Z',
};

function makeDeps(overrides: Partial<RunnerDoctorDeps> = {}): { deps: RunnerDoctorDeps; output: string[] } {
  const output: string[] = [];
  const deps: RunnerDoctorDeps = {
    env: { PATH: '/usr/bin' }, nodeVersion: '22.14.0', runnerVersion: '0.5.0', platform: 'darwin',
    configPath: '/tmp/fake-councilit/runner.json', fileExists: () => true, statMode: () => 0o600,
    loadPairedConfig: () => SAMPLE_PAIRED,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'councilit-hub', schemaVersion: '15' }), {
      status: 200, headers: { 'Content-Type': 'application/json', 'X-Council-It-Version': '0.5.0' },
    }),
    probeCapabilities: async () => ({ claude: true, agy: true, codex: false, ollama: true, ollamaModels: ['qwen2.5:14b', 'llama3.2:latest'] }),
    writeStdout: (line) => output.push(line),
    ...overrides,
  };
  return { deps, output };
}

describe('Milestone 15.2 councilit-runner doctor', () => {
  it('passes all checks on a healthy paired runner and never leaks tokens', async () => {
    const { deps, output } = makeDeps();
    const report = await runRunnerDoctor([], deps);
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.checks.every((c) => c.status === 'pass')).toBe(true);
    const rendered = output.join('\n');
    expect(rendered).toContain('Result: OK');
    expect(rendered).toContain('qwen2.5:14b');
    expect(rendered).not.toContain(FAKE_RUNNER_TOKEN);
  });

  it('emits machine-readable JSON when --json is passed without leaking secrets', async () => {
    const { deps, output } = makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN },
      fileExists: () => false, loadPairedConfig: () => null,
    });
    const report = await runRunnerDoctor(['--json', '--hub', 'https://mcp.councilit.ai'], deps);
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(JSON.parse(output[0]!)).toEqual(report);
    expect(output[0]).not.toContain(FAKE_RUNNER_TOKEN);
  });

  it('warns on Hub/runner version drift while keeping exitCode 0', async () => {
    const { deps } = makeDeps({
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'councilit-hub', schemaVersion: '15', hubVersion: '0.6.0' }), { status: 200 }),
    });
    const report = await runRunnerDoctor([], deps);
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    const hubCheck = report.checks.find((c) => c.id === 'hub_health');
    expect(hubCheck?.status).toBe('warn');
    expect(hubCheck?.summary).toContain('version drift');
  });

  it('fails closed on malformed Hub /health payloads and mismatched Hub/workspace overrides', async () => {
    const rBad = await runRunnerDoctor([], makeDeps({ fetchImpl: async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 }) }).deps);
    expect(rBad.exitCode).toBe(1);
    expect(rBad.checks.find((c) => c.id === 'hub_health')?.status).toBe('fail');

    const rMismatch = await runRunnerDoctor([], makeDeps({ env: { PATH: '/usr/bin', COUNCIL_HUB_WS_URL: 'wss://other.example.com/ws/runner' } }).deps);
    expect(rMismatch.exitCode).toBe(1);
    expect(rMismatch.checks.find((c) => c.id === 'credentials')?.status).toBe('fail');

    // When COUNCIL_RUNNER_SECRET is set, runner ignores paired config Hub/workspace (matches index.ts)
    const rEnvPrecedence = await runRunnerDoctor([], makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN },
      loadPairedConfig: () => ({ ...SAMPLE_PAIRED, workspaceId: 'work', hubHttpUrl: 'https://paired.example.com' }),
    }).deps);
    expect(rEnvPrecedence.workspaceId).toBe('personal');
    expect(rEnvPrecedence.hubHttpUrl).toBe('http://localhost:8787');

    // Empty/whitespace COUNCIL_RUNNER_SECRET must fail instead of falling back to paired config
    const rEmptySecret = await runRunnerDoctor([], makeDeps({ env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: '   ' } }).deps);
    expect(rEmptySecret.exitCode).toBe(1);
    expect(rEmptySecret.checks.find((c) => c.id === 'credentials')?.status).toBe('fail');

    // Trailing-slash or wrong-path COUNCIL_HUB_WS_URL fails even when COUNCIL_HUB_HTTP_URL is valid
    const rBadWs = await runRunnerDoctor([], makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_HUB_HTTP_URL: 'https://mcp.councilit.ai', COUNCIL_HUB_WS_URL: 'wss://mcp.councilit.ai/ws/runner/' },
    }).deps);
    expect(rBadWs.exitCode).toBe(1);
    expect(rBadWs.checks.find((c) => c.id === 'hub_health')?.status).toBe('fail');

    // Invalid workspace ID in env (e.g. hyphenated) fails closed to match Hub WorkspaceIdSchema
    const rBadWsId = await runRunnerDoctor([], makeDeps({ env: { PATH: '/usr/bin', COUNCIL_RUNNER_SECRET: FAKE_RUNNER_TOKEN, COUNCIL_RUNNER_WORKSPACE: 'bad-slug' } }).deps);
    expect(rBadWsId.exitCode).toBe(1);
    expect(rBadWsId.checks.find((c) => c.id === 'workspace_isolation')?.status).toBe('fail');

    // Empty COUNCIL_OLLAMA_HOST fails closed; unreachable/malformed Ollama warns instead of false pass
    const rEmptyOllama = await runRunnerDoctor([], makeDeps({ env: { PATH: '/usr/bin', COUNCIL_OLLAMA_HOST: '' }, isExecutable: () => true }).deps);
    expect(rEmptyOllama.checks.find((c) => c.id === 'ollama')?.status).toBe('fail');
    const rUnhealthyOllama = await runRunnerDoctor([], makeDeps({ probeCapabilities: async () => ({ claude: true, agy: false, codex: false, ollama: false, ollamaModels: [] }) }).deps);
    expect(rUnhealthyOllama.checks.find((c) => c.id === 'ollama')?.status).toBe('warn');
  });

  it('fails when COUNCIL_OLLAMA_HOST is non-loopback without probing it', async () => {
    let probed = false;
    const { deps } = makeDeps({
      env: { PATH: '/usr/bin', COUNCIL_OLLAMA_HOST: 'http://192.168.1.50:11434' },
      isExecutable: (bin) => bin === 'claude',
      probeCapabilities: async () => { probed = true; return { claude: true, agy: false, codex: false, ollama: true, ollamaModels: [] }; },
    });
    const report = await runRunnerDoctor([], deps);
    expect(probed).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.checks.find((c) => c.id === 'ollama')?.status).toBe('fail');
  });

  it('warns when paired config has group/world-readable POSIX permissions', async () => {
    const { deps, output } = makeDeps({ statMode: () => 0o644 });
    const report = await runRunnerDoctor([], deps);
    expect(report.exitCode).toBe(0);
    const credCheck = report.checks.find((c) => c.id === 'credentials');
    expect(credCheck?.status).toBe('warn');
    expect(credCheck?.summary).toContain('0644');
    expect(credCheck?.detail).toContain('chmod 600');
    expect(output.join('\n')).not.toContain(FAKE_RUNNER_TOKEN);
  });

  it('fails on missing credentials, unreachable Hub, and plaintext remote http://', async () => {
    const rMissing = await runRunnerDoctor([], makeDeps({ fileExists: () => false, loadPairedConfig: () => null }).deps);
    expect(rMissing.exitCode).toBe(1);
    expect(rMissing.checks.find((c) => c.id === 'credentials')?.status).toBe('fail');

    const rDown = await runRunnerDoctor([], makeDeps({ fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } }).deps);
    expect(rDown.exitCode).toBe(1);
    expect(rDown.checks.find((c) => c.id === 'hub_health')?.status).toBe('fail');

    const rHttp = await runRunnerDoctor(['--hub', 'http://mcp.councilit.ai'], makeDeps().deps);
    expect(rHttp.exitCode).toBe(1);
    expect(rHttp.checks.find((c) => c.id === 'hub_health')?.summary).toMatch(/plaintext http:\/\//i);
  });

  it('checks per-CLI non-personal workspace isolation without leaking tokens and flags Node < 22', async () => {
    const r1 = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
      loadPairedConfig: () => ({ ...SAMPLE_PAIRED, workspaceId: 'work' }),
      nodeVersion: '20.18.0',
      probeCapabilities: async () => ({ claude: false, agy: false, codex: false, ollama: false, ollamaModels: [] }),
    }).deps);
    expect(r1.exitCode).toBe(1);
    expect(r1.checks.find((c) => c.id === 'node_runtime')?.status).toBe('fail');
    expect(r1.checks.find((c) => c.id === 'local_clis')?.status).toBe('warn');
    expect(r1.checks.find((c) => c.id === 'workspace_isolation')?.status).toBe('warn');

    const rPartial = await runRunnerDoctor(['--workspace', 'work'], makeDeps({
      env: { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN_WORK: FAKE_CLAUDE_TOKEN },
      loadPairedConfig: () => ({ ...SAMPLE_PAIRED, workspaceId: 'work' }),
    }).deps);
    expect(rPartial.checks.find((c) => c.id === 'workspace_isolation')?.status).toBe('warn');
    expect(rPartial.checks.find((c) => c.id === 'workspace_isolation')?.summary).toContain('agy');

    const configured = makeDeps({
      env: { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN_WORK: FAKE_CLAUDE_TOKEN, COUNCIL_CLI_HOME_WORK: '/tmp/work-home' },
      loadPairedConfig: () => ({ ...SAMPLE_PAIRED, workspaceId: 'work' }),
    });
    const r2 = await runRunnerDoctor(['--workspace', 'work', '--json'], configured.deps);
    expect(r2.ok).toBe(true);
    expect(r2.checks.find((c) => c.id === 'workspace_isolation')?.status).toBe('pass');
    expect(configured.output.join('\n')).not.toContain(FAKE_CLAUDE_TOKEN);
  });
});
