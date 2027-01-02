import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { isAllowedOAuthIssuer, runDoctorCommand, type DoctorDeps, type DoctorOptions, type DoctorReport } from '../src/cli-doctor.js';
import { HUB_VERSION } from '../src/mcp.js';

const SECRET_TOKEN = 'ci_tok_super_secret_doctor_test_value_998877';
const RUNNER_SECRET = 'runner_tok_must_never_be_read_or_logged_445566';
const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const smokeRow = (provider: string, model: string, source = 'direct', ok = true) =>
  ({ provider, source, mode: 'json', model, ok, latencyMs: 120, detail: ok ? 'ok' : 'err' });
const checkOf = (r: DoctorReport, id: string) => r.checks.find((c) => c.id === id);

type FetchOverrides = Partial<Record<'health' | 'oauth' | 'capabilities' | 'authMe' | 'ollama' | 'smoke', (init?: RequestInit) => Promise<Response> | Response>>;

function makeMockFetch(overrides: FetchOverrides = {}) {
  const calls: Array<{ url: string; method: string; auth?: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), hdrs = init?.headers as Record<string, string> | undefined;
    calls.push({ url, method: init?.method ?? 'GET', auth: hdrs?.Authorization });
    if (url.endsWith('/health')) return overrides.health ? overrides.health(init) : jsonRes({ ok: true, service: 'councilit-hub', schemaVersion: '012_test' }, 200, { 'X-Council-It-Version': HUB_VERSION });
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return overrides.oauth ? overrides.oauth(init) : jsonRes({
        issuer: 'https://councilit.ai', authorization_endpoint: 'https://councilit.ai/oauth/authorize',
        token_endpoint: 'https://councilit.ai/oauth/token', registration_endpoint: 'https://councilit.ai/oauth/register',
        response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (url.endsWith('/auth/me')) return overrides.authMe ? overrides.authMe(init) : jsonRes({ authenticated: true, user: { isAdmin: true, authMethod: 'owner_key' } });
    if (url.includes('/api/capabilities')) {
      return overrides.capabilities ? overrides.capabilities(init) : jsonRes({
        runnerOnline: true, runnerStatus: { online: true }, needsBootstrap: false,
        effectiveHostedModels: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash' },
        hostedProviders: { anthropic: true, openai: true, google: false },
        hostedProviderSources: { anthropic: 'direct', openai: 'direct', google: 'none' },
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
    for (const expected of ['[PASS] Node runtime', '[PASS] Hub health', '[PASS] Version alignment', '[PASS] OAuth discovery', '[PASS] Auth & capabilities', '[PASS] Local Ollama: Reachable at http://127.0.0.1:11434 (2 model(s))', '[SKIP] Provider smoke']) {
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
    expect(parsed.checks.map((c) => c.id)).toEqual(['node_runtime', 'hub_health', 'version_drift', 'oauth_discovery', 'auth_capabilities', 'runner_config', 'local_clis', 'local_ollama', 'provider_smoke']);
  });

  it('emits version drift warning, rejects non-Hub /health, fails on Node < 22, and sanitizes fetch errors', async () => {
    const res = await runDoc({
      health: () => jsonRes({ ok: true, service: 'councilit-hub', schemaVersion: '012_test' }, 200, { 'X-Council-It-Version': '9.9.9' }),
      capabilities: () => { throw new Error(`proxy failed Authorization: Bearer ${SECRET_TOKEN}`); },
    }, {}, { cliVersion: '0.5.0', nodeVersion: '20.18.0' });
    expect([res.code, checkOf(res.report, 'node_runtime')?.status, checkOf(res.report, 'version_drift')?.status, checkOf(res.report, 'auth_capabilities')?.status]).toEqual([1, 'fail', 'warn', 'fail']);
    expect(res.out.join('\n')).not.toContain(SECRET_TOKEN);

    const other = await runDoc({ health: () => jsonRes({ ok: true, service: 'other-api' }) });
    expect([other.code, checkOf(other.report, 'hub_health')?.status, other.calls.some((c) => c.url.includes('/api/capabilities'))]).toEqual([1, 'fail', false]);
  });

  it('requires owner_key bearer auth and fails closed on dev_open, cookie sessions, unauthorized workspace, malformed caps, and default-hub owner key', async () => {
    const noTok = await runDoc({}, {}, { env: { PATH: '/usr/local/bin' } });
    expect([noTok.code, checkOf(noTok.report, 'auth_capabilities')?.status, noTok.calls.some((c) => c.url.includes('/auth/me'))]).toEqual([0, 'warn', false]);

    for (const authMethod of ['dev_open', 'google', 'magic_link', 'spoofed']) {
      const badAuth = await runDoc({ authMe: () => jsonRes({ authenticated: true, user: { isAdmin: true, authMethod } }) });
      expect([badAuth.code, badAuth.calls.some((c) => c.url.includes('/api/capabilities'))]).toEqual([1, false]);
    }
    expect((await runDoc({ capabilities: () => jsonRes({ runnerOnline: false, hostedProviders: { anthropic: true } }) })).code).toBe(1);
    const forbid = await runDoc({ capabilities: () => jsonRes({ runnerOnline: false, runnerStatus: { online: false }, hostedProviders: { anthropic: true } }) }, { workspaceId: 'team' });
    expect([forbid.code, checkOf(forbid.report, 'auth_capabilities')?.summary]).toEqual([1, expect.stringContaining('not authorized')]);
    const badShape = await runDoc({ capabilities: () => jsonRes({ needsBootstrap: false, runnerOnline: true, runnerStatus: { online: true }, effectiveHostedModels: { anthropic: '', openai: 'o1', google: 'g1' }, hostedProviders: { anthropic: true, openai: true, google: false }, hostedProviderSources: { anthropic: 'direct', openai: 'direct', google: 'none' } }) });
    expect([badShape.code, checkOf(badShape.report, 'auth_capabilities')?.summary]).toEqual([1, expect.stringContaining('Malformed')]);
    const reflect = await runDoc({ capabilities: () => jsonRes({ error: SECRET_TOKEN }, 401) });
    expect(reflect.code).toBe(1);
    expect(reflect.out.join('\n')).not.toContain(SECRET_TOKEN);
    const owner = await runDoc({}, {}, { env: { COUNCIL_OWNER_KEY: SECRET_TOKEN } });
    expect([owner.code, checkOf(owner.report, 'auth_capabilities')?.summary, owner.calls.some((c) => c.url.includes('/auth/me'))]).toEqual([1, expect.stringContaining('Refusing to send COUNCIL_OWNER_KEY'), false]);
  });

  it('enforces numeric loopback Ollama, validates Ollama model entries, checks HTTPS hub, and checks runner config perms without reading secrets', async () => {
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

    tempDir = await mkdtemp(path.join(tmpdir(), 'councilit-doctor-'));
    const cfgPath = path.join(tempDir, 'runner.json');
    await writeFile(cfgPath, JSON.stringify({ runnerToken: RUNNER_SECRET }), 'utf8');
    await chmod(cfgPath, 0o644);
    const cfgRes = await runDoc({ ollama: () => { throw new Error('ECONNREFUSED'); } }, {}, { env: { COUNCIL_TOKEN: SECRET_TOKEN, COUNCIL_RUNNER_CONFIG_FILE: cfgPath }, statFile: undefined });
    expect([cfgRes.code, checkOf(cfgRes.report, 'local_ollama')?.status]).toEqual([0, 'skip']);
    expect(checkOf(cfgRes.report, 'runner_config')).toMatchObject({ status: 'warn', summary: expect.stringContaining('0644') });
    expect(cfgRes.out.join('\n')).not.toContain(RUNNER_SECRET);
  });

  it('validates OAuth 2.1 DCR metadata and opt-in --smoke provider probes fail-closed', async () => {
    const mcpIssuerRun = await runDoc({
      oauth: () => jsonRes({
        issuer: 'https://mcp.councilit.ai', authorization_endpoint: 'https://mcp.councilit.ai/oauth/authorize',
        token_endpoint: 'https://mcp.councilit.ai/oauth/token', registration_endpoint: 'https://mcp.councilit.ai/oauth/register',
        response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
      }),
    });
    expect([mcpIssuerRun.code, checkOf(mcpIssuerRun.report, 'oauth_discovery')?.status]).toEqual([0, 'pass']);
    expect(checkOf(mcpIssuerRun.report, 'oauth_discovery')?.summary).toContain('https://mcp.councilit.ai');

    expect(isAllowedOAuthIssuer('https://councilit.ai', 'https://councilit.ai/')).toBe(true);
    expect(isAllowedOAuthIssuer('https://councilit.ai', 'https://mcp.councilit.ai')).toBe(true);
    expect(isAllowedOAuthIssuer('https://councilit.ai', 'https://mcp.councilit.ai/')).toBe(true);
    expect(isAllowedOAuthIssuer('https://mcp.councilit.ai', 'https://mcp.councilit.ai')).toBe(true);
    for (const [hub, iss] of [
      ['https://councilit.ai', 'https://evil.example.com'],
      ['https://councilit.ai', 'http://mcp.councilit.ai'],
      ['https://councilit.ai:8443', 'https://mcp.councilit.ai'],
      ['https://councilit.ai:8443', 'https://mcp.councilit.ai:8443'],
      ['https://councilit.ai', 'https://mcp.councilit.ai:8443'],
      ['https://mcp.councilit.ai', 'https://mcp.mcp.councilit.ai'],
      ['http://councilit.ai', 'https://mcp.councilit.ai'],
      ['https://localhost', 'https://mcp.localhost'],
      ['https://127.0.0.1', 'https://mcp.127.0.0.1'],
      ['https://councilit.ai/subpath', 'https://mcp.councilit.ai'],
    ] as const) {
      expect(isAllowedOAuthIssuer(hub, iss)).toBe(false);
    }

    for (const badOAuth of [
      () => jsonRes({ issuer: 'https://evil.example.com', authorization_endpoint: 'https://evil.example.com/oauth/authorize', token_endpoint: 'https://evil.example.com/oauth/token', registration_endpoint: 'https://evil.example.com/oauth/register', response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] }),
      () => jsonRes({ issuer: 'http://mcp.councilit.ai', authorization_endpoint: 'http://mcp.councilit.ai/oauth/authorize', token_endpoint: 'http://mcp.councilit.ai/oauth/token', registration_endpoint: 'http://mcp.councilit.ai/oauth/register', response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] }),
      () => jsonRes({ issuer: 'https://councilit.ai', authorization_endpoint: 'https://evil.example/oauth/authorize', token_endpoint: 'https://councilit.ai/oauth/token', registration_endpoint: 'https://councilit.ai/oauth/register', response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] }),
      () => jsonRes({ issuer: 'https://councilit.ai', authorization_endpoint: 'https://councilit.ai/oauth/authorize', token_endpoint: 'https://councilit.ai/oauth/token', registration_endpoint: 'https://councilit.ai/oauth/register', response_types_supported: ['token'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] }),
    ]) {
      const res = await runDoc({ oauth: badOAuth });
      expect([res.code, checkOf(res.report, 'oauth_discovery')?.status]).toEqual([1, 'fail']);
    }

    const noTok = await runDoc({}, { smoke: true }, { env: {} });
    expect([noTok.code, noTok.calls.some((c) => c.url.includes('smoke-providers'))]).toEqual([1, false]);
    expect((await runDoc({}, { smoke: true })).code).toBe(0);
    // Reject incomplete gateway coverage (xaiAutoEnabled=false with google='none') and wrong smoke route
    expect((await runDoc({ capabilities: () => jsonRes({ needsBootstrap: false, runnerOnline: true, runnerStatus: { online: true }, effectiveHostedModels: { anthropic: 'c1', openai: 'o1', google: 'g1' }, hostedProviders: { anthropic: true, openai: true, google: false }, hostedProviderSources: { anthropic: 'direct', openai: 'direct', google: 'none' }, xaiConfigured: true, xaiAutoEnabled: false, xaiModel: 'grok-4' }) }, { smoke: true })).code).toBe(1);

    for (const badSmoke of [
      () => jsonRes({ workspaceId: 'personal', results: [] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6')] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6', 'openrouter'), smokeRow('openai', 'gpt-4.1-mini')] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('openai', 'gpt-4.1-mini'), smokeRow('google', 'gemini-2.5-flash')] }),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'wrong-model'), smokeRow('openai', 'gpt-4.1-mini')] }),
      () => jsonRes({ workspaceId: 'other', results: [smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('openai', 'gpt-4.1-mini')] }),
      () => jsonRes({ error: 'rate_limited' }, 429),
      () => jsonRes({ workspaceId: 'personal', results: [smokeRow('anthropic', 'claude-sonnet-4-6'), smokeRow('openai', 'gpt-4.1-mini', 'direct', false)] }),
    ]) {
      expect((await runDoc({ smoke: badSmoke }, { smoke: true })).code).toBe(1);
    }
  });
});
