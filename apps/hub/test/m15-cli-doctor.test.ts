import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { runDoctorCommand, type DoctorDeps, type DoctorOptions, type DoctorReport } from '../src/cli-doctor.js';
import { HUB_VERSION } from '../src/mcp.js';

const SECRET_TOKEN = 'ci_tok_super_secret_doctor_test_value_998877';
const RUNNER_SECRET = 'runner_tok_must_never_be_read_or_logged_445566';
const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const smokeRow = (provider: string, model: string, source = 'direct', ok = true) =>
  ({ provider, source, mode: 'json', model, ok, latencyMs: 120, detail: ok ? 'ok' : 'err' });
const checkOf = (r: DoctorReport, id: string) => r.checks.find((c) => c.id === id);

type FetchOverrides = Partial<Record<'health' | 'capabilities' | 'authMe' | 'ollama' | 'smoke', (init?: RequestInit) => Promise<Response> | Response>>;

function makeMockFetch(overrides: FetchOverrides = {}) {
  const calls: Array<{ url: string; method: string; auth?: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), hdrs = init?.headers as Record<string, string> | undefined;
    calls.push({ url, method: init?.method ?? 'GET', auth: hdrs?.Authorization });
    if (url.endsWith('/health')) return overrides.health ? overrides.health(init) : jsonRes({ ok: true, service: 'councilit-hub', schemaVersion: '012_test' }, 200, { 'X-Council-It-Version': HUB_VERSION });
    if (url.endsWith('/auth/me')) return overrides.authMe ? overrides.authMe(init) : jsonRes({ authenticated: true, user: { isAdmin: true, authMethod: 'owner_key' } });
    if (url.includes('/api/capabilities')) {
      return overrides.capabilities ? overrides.capabilities(init) : jsonRes({
        runnerOnline: true, runnerStatus: { online: true }, needsBootstrap: false,
        effectiveHostedModels: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash' },
        hostedProviders: { anthropic: true, openai: true, google: false }, hostedProviderSources: { anthropic: 'direct', openai: 'direct', google: 'none' },
      });
    }
    if (url.endsWith('/api/tags')) return overrides.ollama ? overrides.ollama(init) : jsonRes({ models: [{ name: 'qwen2.5:14b' }, { name: 'llama3.2:latest' }] });
    if (url.endsWith('/api/settings/smoke-providers')) {
      return overrides.smoke ? overrides.smoke(init) : jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('openai', 'gpt-4.1-mini')] });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function baseDeps(fetchImpl: typeof fetch, extra: Partial<DoctorDeps> = {}): { deps: DoctorDeps; out: string[] } {
  const out: string[] = [];
  return {
    out,
    deps: {
      env: { COUNCIL_TOKEN: SECRET_TOKEN, PATH: '/usr/local/bin' }, fetchImpl, stdout: (s) => out.push(s),
      nodeVersion: '22.14.0', cliVersion: HUB_VERSION, platform: 'darwin', homeDir: '/nonexistent-doctor-home',
      statFile: async () => ({ mode: 0o100600, isFile: () => true }), hasBinary: (name) => name === 'claude' || name === 'codex', ...extra,
    },
  };
}

function runDoc(overrides: FetchOverrides = {}, optExtra: Partial<DoctorOptions> = {}, depExtra: Partial<DoctorDeps> = {}) {
  const m = makeMockFetch(overrides);
  const b = baseDeps(m.fetchImpl, depExtra);
  return runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false, ...optExtra }, b.deps)
    .then((r) => ({ ...r, calls: m.calls, out: b.out, fetchImpl: m.fetchImpl, deps: b.deps }));
}

describe('CLI Doctor (councilit doctor)', () => {
  let tempDir: string | null = null;
  afterEach(async () => { if (tempDir) { await rm(tempDir, { recursive: true, force: true }); tempDir = null; } });

  it('passes a healthy diagnostic run in text and --json modes without leaking secrets', async () => {
    const textRun = await runDoc();
    expect([textRun.code, textRun.report.ok]).toEqual([0, true]);
    const textOut = textRun.out.join('\n');
    for (const expected of ['[PASS] Node runtime', '[PASS] Hub health', '[PASS] Version alignment', '[PASS] Auth & capabilities', '[PASS] Local Ollama: Reachable at http://127.0.0.1:11434 (2 model(s))', '[SKIP] Provider smoke']) {
      expect(textOut).toContain(expected);
    }
    expect(textOut).not.toContain(SECRET_TOKEN);
    expect(textRun.calls.some((c) => c.url.includes('smoke-providers'))).toBe(false);

    const outJson: string[] = [];
    const cliCode = await runCli(['doctor', '--hub', 'https://councilit.ai', '--json'], {
      env: { COUNCIL_TOKEN: SECRET_TOKEN }, fetchImpl: textRun.fetchImpl, stdout: (s) => outJson.push(s), stderr: () => {},
      doctorDeps: { ...textRun.deps, stdout: (s) => outJson.push(s) },
    });
    expect(cliCode).toBe(0);
    expect(outJson.join('\n')).not.toContain(SECRET_TOKEN);
    const parsed = JSON.parse(outJson.join('\n')) as DoctorReport;
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.map((c) => c.id)).toEqual(['node_runtime', 'hub_health', 'version_drift', 'auth_capabilities', 'runner_config', 'local_clis', 'local_ollama', 'provider_smoke']);
  });

  it('emits version drift warning, rejects non-Hub /health, fails on Node < 22, and sanitizes fetch errors containing tokens', async () => {
    const res = await runDoc({
      health: () => jsonRes({ ok: true, service: 'councilit-hub', schemaVersion: '012_test' }, 200, { 'X-Council-It-Version': '9.9.9' }),
      capabilities: () => { throw new Error(`proxy failed Authorization: Bearer ${SECRET_TOKEN}`); },
    }, {}, { cliVersion: '0.5.0', nodeVersion: '20.18.0' });
    expect([res.code, checkOf(res.report, 'node_runtime')?.status, checkOf(res.report, 'version_drift')?.status, checkOf(res.report, 'auth_capabilities')?.status]).toEqual([1, 'fail', 'warn', 'fail']);
    expect(res.out.join('\n')).not.toContain(SECRET_TOKEN);

    const other = await runDoc({ health: () => jsonRes({ ok: true, service: 'other-api' }) });
    expect([other.code, checkOf(other.report, 'hub_health')?.status, other.calls.some((c) => c.url.includes('/api/capabilities'))]).toEqual([1, 'fail', false]);
  });

  it('handles missing/invalid tokens, unauthorized workspace, malformed capabilities, and COUNCIL_OWNER_KEY block', async () => {
    const noTok = await runDoc({}, {}, { env: { PATH: '/usr/local/bin' } });
    expect([noTok.code, checkOf(noTok.report, 'auth_capabilities')?.status, noTok.calls.some((c) => c.url.includes('/api/capabilities'))]).toEqual([0, 'warn', false]);
    expect((await runDoc({ capabilities: () => jsonRes({ runnerOnline: false, hostedProviders: { anthropic: true } }) })).code).toBe(1);
    const forbid = await runDoc({ capabilities: () => jsonRes({ runnerOnline: false, runnerStatus: { online: false }, hostedProviders: { anthropic: true } }) }, { workspaceId: 'team' });
    expect([forbid.code, checkOf(forbid.report, 'auth_capabilities')?.summary]).toEqual([1, expect.stringContaining('not authorized')]);
    const badShape = await runDoc({ capabilities: () => jsonRes({ runnerOnline: true, runnerStatus: { online: true }, effectiveHostedModels: {}, hostedProviders: { anthropic: 'yes', openai: true, google: false }, hostedProviderSources: {} }) });
    expect([badShape.code, checkOf(badShape.report, 'auth_capabilities')?.summary]).toEqual([1, expect.stringContaining('Malformed')]);
    const reflect = await runDoc({ capabilities: () => jsonRes({ error: SECRET_TOKEN }, 401) });
    expect(reflect.code).toBe(1);
    expect(reflect.out.join('\n')).not.toContain(SECRET_TOKEN);
    const owner = await runDoc({}, {}, { env: { COUNCIL_OWNER_KEY: SECRET_TOKEN } });
    expect([owner.code, checkOf(owner.report, 'auth_capabilities')?.summary, owner.calls.some((c) => c.url.includes('/api/capabilities'))]).toEqual([1, expect.stringContaining('Refusing to send COUNCIL_OWNER_KEY'), false]);
  });

  it('rejects non-loopback/malformed Ollama URLs without leaking credentials, warns on non-Ollama responses, and enforces HTTPS hub', async () => {
    for (const badHost of ['http://192.168.1.50:11434', 'http://localhost:11434', `http://user:${SECRET_TOKEN}@bad host`]) {
      const res = await runDoc({}, {}, { env: { COUNCIL_TOKEN: SECRET_TOKEN, COUNCIL_OLLAMA_HOST: badHost } });
      expect([res.code, checkOf(res.report, 'local_ollama')?.status, res.calls.some((c) => c.url.includes('192.168.1.50') || c.url.includes('localhost'))]).toEqual([1, 'fail', false]);
      expect(res.out.join('\n')).not.toContain(SECRET_TOKEN);
    }
    expect(checkOf((await runDoc({ ollama: () => new Response('<html>not ollama</html>', { status: 200 }) })).report, 'local_ollama')?.status).toBe('warn');
    expect(checkOf((await runDoc({ ollama: () => jsonRes({ models: [{ bad: 1 }] }) })).report, 'local_ollama')?.status).toBe('warn');
    expect(checkOf((await runDoc({}, {}, { env: { COUNCIL_TOKEN: SECRET_TOKEN, COUNCIL_OLLAMA_HOST: 'http://[::1]:11434' } })).report, 'local_ollama')?.status).toBe('pass');

    const { fetchImpl } = makeMockFetch();
    const err: string[] = [], errBad: string[] = [];
    expect(await runCli(['doctor', '--hub', 'http://example.com'], { fetchImpl, stderr: (s) => err.push(s), stdout: () => {} })).toBe(1);
    expect(err.join('\n')).toContain('Refusing insecure http://');
    expect(await runCli(['doctor', '--hub', `https://u:${SECRET_TOKEN}@bad host`], { fetchImpl, stderr: (s) => errBad.push(s), stdout: () => {} })).toBe(1);
    expect(errBad.join('\n')).not.toContain(SECRET_TOKEN);
  });

  it('warns on insecure POSIX runner config permissions without ever reading or echoing token contents', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'councilit-doctor-'));
    const cfgPath = path.join(tempDir, 'runner.json');
    await writeFile(cfgPath, JSON.stringify({ runnerToken: RUNNER_SECRET }), 'utf8');
    await chmod(cfgPath, 0o644);
    const res = await runDoc({ ollama: () => { throw new Error('ECONNREFUSED'); } }, {}, { env: { COUNCIL_TOKEN: SECRET_TOKEN, COUNCIL_RUNNER_CONFIG_FILE: cfgPath }, statFile: undefined });
    expect([res.code, checkOf(res.report, 'local_ollama')?.status]).toEqual([0, 'skip']);
    expect(checkOf(res.report, 'runner_config')).toMatchObject({ status: 'warn', summary: expect.stringContaining('0644') });
    expect(res.out.join('\n')).not.toContain(RUNNER_SECRET);
  });

  it('guards --smoke behind explicit flag + non-dev_open admin token and fails closed on empty, incomplete, mismatched, or failing results', async () => {
    const noTok = await runDoc({}, { smoke: true }, { env: {} });
    expect([noTok.code, noTok.calls.some((c) => c.url.includes('smoke-providers'))]).toEqual([1, false]);
    const devOpen = await runDoc({ authMe: () => jsonRes({ authenticated: true, user: { isAdmin: true, authMethod: 'dev_open' } }) }, { smoke: true });
    expect([devOpen.code, checkOf(devOpen.report, 'auth_capabilities')?.status, devOpen.calls.some((c) => c.url.includes('smoke-providers'))]).toEqual([1, 'fail', false]);
    const badMe = await runDoc({ authMe: () => jsonRes({ authenticated: true, user: { isAdmin: true, authMethod: 'spoofed' } }) }, { smoke: true });
    expect([badMe.code, badMe.calls.some((c) => c.url.includes('smoke-providers'))]).toEqual([1, false]);
    expect((await runDoc({}, { smoke: true })).code).toBe(0);

    // Gateway-backed Hub (including xAI over openrouter) passes and rejects mismatched/incomplete xAI gateway claims
    const gwCaps = () => jsonRes({ runnerOnline: true, runnerStatus: { online: true }, needsBootstrap: false, effectiveHostedModels: { anthropic: 'c1', openai: 'o1', google: 'g1' }, hostedProviders: { anthropic: true, openai: true, google: true }, hostedProviderSources: { anthropic: 'direct', openai: 'openrouter', google: 'openrouter' }, xaiConfigured: true, xaiAutoEnabled: false, xaiModel: 'grok-4' });
    expect((await runDoc({ capabilities: gwCaps, smoke: () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'c1'), smokeRow('openai', 'o1', 'openrouter'), smokeRow('google', 'g1', 'openrouter'), smokeRow('xai', 'grok-4', 'openrouter')] }) }, { smoke: true })).code).toBe(0);
    expect((await runDoc({ capabilities: gwCaps, smoke: () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'c1'), smokeRow('openai', 'o1', 'openrouter'), smokeRow('google', 'g1', 'openrouter'), smokeRow('xai', 'grok-4', 'vercel_ai_gateway')] }) }, { smoke: true })).code).toBe(1);
    expect((await runDoc({ capabilities: () => jsonRes({ runnerOnline: true, runnerStatus: { online: true }, needsBootstrap: false, effectiveHostedModels: { anthropic: 'c1', openai: 'o1', google: 'g1' }, hostedProviders: { anthropic: true, openai: true, google: true }, hostedProviderSources: { anthropic: 'direct', openai: 'openrouter', google: 'openrouter' } }) }, { smoke: true })).code).toBe(1);

    // Empty, incomplete, extra/unconfigured provider, wrong model/source, duplicate provider, wrong workspace, 429, and invalid source fail closed
    for (const badSmoke of [
      () => jsonRes({ workspaceId: 'personal', results: [] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6')] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('openai', 'gpt-4.1-mini'), smokeRow('google', 'gemini-2.5-flash')] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('openai', 'gpt-4.1-mini'), smokeRow('xai', 'grok-4')] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'wrong-model'), smokeRow('openai', 'gpt-4.1-mini')] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6', 'openrouter'), smokeRow('openai', 'gpt-4.1-mini')] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('openai', 'gpt-4.1-mini')] }),
      () => jsonRes({ workspaceId: 'other', results: [smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('openai', 'gpt-4.1-mini')] }),
      () => jsonRes({ error: 'rate_limited' }, 429),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6', 'none'), smokeRow('openai', 'gpt-4.1-mini')] }),
    ]) {
      expect((await runDoc({ smoke: badSmoke }, { smoke: true })).code).toBe(1);
    }

    const failSmoke = await runDoc({ smoke: () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('openai', 'gpt-4.1-mini', 'direct', false)] }) }, { smoke: true });
    expect([failSmoke.code, failSmoke.calls.some((c) => c.url.endsWith('/api/settings/smoke-providers') && c.method === 'POST'), checkOf(failSmoke.report, 'provider_smoke')?.summary]).toEqual([1, true, expect.stringContaining('1/2 hosted provider(s) passed')]);
  });
});
