import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { runDoctorCommand, type DoctorDeps, type DoctorReport } from '../src/cli-doctor.js';
import { HUB_VERSION } from '../src/mcp.js';

const SECRET_TOKEN = 'ci_tok_super_secret_doctor_test_value_998877';
const RUNNER_SECRET = 'runner_tok_must_never_be_read_or_logged_445566';

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function makeMockFetch(overrides: {
  health?: () => Promise<Response> | Response;
  capabilities?: (init?: RequestInit) => Promise<Response> | Response;
  ollama?: () => Promise<Response> | Response;
  smoke?: (init?: RequestInit) => Promise<Response> | Response;
} = {}) {
  const calls: Array<{ url: string; method: string; auth?: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const hdrs = init?.headers as Record<string, string> | undefined;
    calls.push({ url, method: init?.method ?? 'GET', auth: hdrs?.Authorization });
    if (url.endsWith('/health')) return overrides.health ? overrides.health() : jsonRes({ ok: true, service: 'councilit-hub', schemaVersion: '012_test' }, 200, { 'X-Council-It-Version': HUB_VERSION });
    if (url.includes('/api/capabilities')) {
      return overrides.capabilities ? overrides.capabilities(init) : jsonRes({
        runnerOnline: true, runnerStatus: { online: true }, needsBootstrap: false,
        effectiveHostedModels: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash' },
        hostedProviders: { anthropic: true, openai: true, google: false },
        hostedProviderSources: { anthropic: 'direct', openai: 'vercel_ai_gateway', google: 'none' },
      });
    }
    if (url.endsWith('/api/tags')) return overrides.ollama ? overrides.ollama() : jsonRes({ models: [{ name: 'qwen2.5:14b' }, { name: 'llama3.2:latest' }] });
    if (url.endsWith('/api/settings/smoke-providers')) {
      return overrides.smoke ? overrides.smoke(init) : jsonRes({
        workspaceId: 'personal',
        results: [{ provider: 'anthropic', source: 'direct', ok: true, latencyMs: 120 }, { provider: 'openai', source: 'vercel_ai_gateway', ok: true, latencyMs: 140 }],
      });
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

describe('CLI Doctor (councilit doctor)', () => {
  let tempDir: string | null = null;
  afterEach(async () => { if (tempDir) { await rm(tempDir, { recursive: true, force: true }); tempDir = null; } });

  it('passes a healthy diagnostic run in text and --json modes without leaking secrets', async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const { deps, out } = baseDeps(fetchImpl);
    const textRun = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, deps);
    expect(textRun.code).toBe(0);
    expect(textRun.report.ok).toBe(true);
    const textOut = out.join('\n');
    expect(textOut).toContain('[PASS] Node runtime');
    expect(textOut).toContain('[PASS] Hub health');
    expect(textOut).toContain('[PASS] Version alignment');
    expect(textOut).toContain('[PASS] Auth & capabilities');
    expect(textOut).toContain('[PASS] Local Ollama: Reachable at http://127.0.0.1:11434 (2 model(s))');
    expect(textOut).toContain('[SKIP] Provider smoke');
    expect(textOut).not.toContain(SECRET_TOKEN);
    expect(calls.some((c) => c.url.includes('smoke-providers'))).toBe(false);

    const outJson: string[] = [];
    const cliCode = await runCli(['doctor', '--hub', 'https://councilit.ai', '--json'], {
      env: { COUNCIL_TOKEN: SECRET_TOKEN }, fetchImpl, stdout: (s) => outJson.push(s), stderr: () => {},
      doctorDeps: { ...deps, stdout: (s) => outJson.push(s) },
    });
    expect(cliCode).toBe(0);
    expect(outJson.join('\n')).not.toContain(SECRET_TOKEN);
    const parsed = JSON.parse(outJson.join('\n')) as DoctorReport;
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.map((c) => c.id)).toEqual(['node_runtime', 'hub_health', 'version_drift', 'auth_capabilities', 'runner_config', 'local_clis', 'local_ollama', 'provider_smoke']);
  });

  it('emits version drift warning, fails on Node < 22, and sanitizes fetch errors containing tokens', async () => {
    const { fetchImpl } = makeMockFetch({
      health: () => jsonRes({ ok: true, schemaVersion: '012_test' }, 200, { 'X-Council-It-Version': '9.9.9' }),
      capabilities: () => { throw new Error(`proxy failed Authorization: Bearer ${SECRET_TOKEN}`); },
    });
    const { deps, out } = baseDeps(fetchImpl, { cliVersion: '0.5.0', nodeVersion: '20.18.0' });
    const res = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, deps);
    expect(res.code).toBe(1);
    expect(res.report.checks.find((c) => c.id === 'node_runtime')?.status).toBe('fail');
    expect(res.report.checks.find((c) => c.id === 'version_drift')?.status).toBe('warn');
    expect(res.report.checks.find((c) => c.id === 'auth_capabilities')?.status).toBe('fail');
    expect(out.join('\n')).not.toContain(SECRET_TOKEN);
  });

  it('handles missing/invalid tokens, unauthorized workspace, malformed capabilities, and COUNCIL_OWNER_KEY block', async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const noTok = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, baseDeps(fetchImpl, { env: { PATH: '/usr/local/bin' } }).deps);
    expect(noTok.code).toBe(0);
    expect(noTok.report.checks.find((c) => c.id === 'auth_capabilities')?.status).toBe('warn');
    expect(calls.some((c) => c.url.includes('/api/capabilities'))).toBe(false);

    const { fetchImpl: unauthFetch } = makeMockFetch({ capabilities: () => jsonRes({ runnerOnline: false, hostedProviders: { anthropic: true } }) });
    expect((await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, baseDeps(unauthFetch).deps)).code).toBe(1);

    const { fetchImpl: forbidFetch } = makeMockFetch({ capabilities: () => jsonRes({ runnerOnline: false, runnerStatus: { online: false }, hostedProviders: { anthropic: true } }) });
    const forbidRes = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false, workspaceId: 'team' }, baseDeps(forbidFetch).deps);
    expect(forbidRes.code).toBe(1);
    expect(forbidRes.report.checks.find((c) => c.id === 'auth_capabilities')?.summary).toContain('not authorized');

    const { fetchImpl: badShapeFetch } = makeMockFetch({ capabilities: () => jsonRes({ runnerOnline: 'yes', runnerStatus: null, effectiveHostedModels: {}, hostedProviders: {}, hostedProviderSources: {} }) });
    const badShapeRes = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, baseDeps(badShapeFetch).deps);
    expect(badShapeRes.code).toBe(1);
    expect(badShapeRes.report.checks.find((c) => c.id === 'auth_capabilities')?.summary).toContain('Malformed');

    const { fetchImpl: ownerFetch, calls: ownerCalls } = makeMockFetch();
    const ownerRes = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, baseDeps(ownerFetch, { env: { COUNCIL_OWNER_KEY: SECRET_TOKEN } }).deps);
    expect(ownerRes.code).toBe(1);
    expect(ownerRes.report.checks.find((c) => c.id === 'auth_capabilities')?.summary).toContain('Refusing to send COUNCIL_OWNER_KEY');
    expect(ownerCalls.some((c) => c.url.includes('/api/capabilities'))).toBe(false);
  });

  it('rejects non-loopback/malformed Ollama URLs without leaking credentials, warns on non-Ollama responses, and enforces HTTPS hub', async () => {
    const { fetchImpl, calls } = makeMockFetch();
    for (const badHost of ['http://192.168.1.50:11434', 'http://localhost:11434', `http://user:${SECRET_TOKEN}@bad host`]) {
      const { deps, out } = baseDeps(fetchImpl, { env: { COUNCIL_TOKEN: SECRET_TOKEN, COUNCIL_OLLAMA_HOST: badHost } });
      const res = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, deps);
      expect(res.code).toBe(1);
      expect(res.report.checks.find((c) => c.id === 'local_ollama')?.status).toBe('fail');
      expect(out.join('\n')).not.toContain(SECRET_TOKEN);
    }
    expect(calls.some((c) => c.url.includes('192.168.1.50') || c.url.includes('localhost'))).toBe(false);

    const { fetchImpl: nonOllamaFetch } = makeMockFetch({ ollama: () => new Response('<html>not ollama</html>', { status: 200 }) });
    expect((await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, baseDeps(nonOllamaFetch).deps)).report.checks.find((c) => c.id === 'local_ollama')?.status).toBe('warn');

    const v6Res = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, baseDeps(fetchImpl, { env: { COUNCIL_TOKEN: SECRET_TOKEN, COUNCIL_OLLAMA_HOST: 'http://[::1]:11434' } }).deps);
    expect(v6Res.report.checks.find((c) => c.id === 'local_ollama')?.status).toBe('pass');

    const err: string[] = [];
    expect(await runCli(['doctor', '--hub', 'http://example.com'], { fetchImpl, stderr: (s) => err.push(s), stdout: () => {} })).toBe(1);
    expect(err.join('\n')).toContain('Refusing insecure http://');
    const errBad: string[] = [];
    expect(await runCli(['doctor', '--hub', `https://u:${SECRET_TOKEN}@bad host`], { fetchImpl, stderr: (s) => errBad.push(s), stdout: () => {} })).toBe(1);
    expect(errBad.join('\n')).not.toContain(SECRET_TOKEN);
  });

  it('warns on insecure POSIX runner config permissions without ever reading or echoing token contents', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'councilit-doctor-'));
    const cfgPath = path.join(tempDir, 'runner.json');
    await writeFile(cfgPath, JSON.stringify({ runnerToken: RUNNER_SECRET }), 'utf8');
    await chmod(cfgPath, 0o644);
    const { fetchImpl } = makeMockFetch({ ollama: () => { throw new Error('ECONNREFUSED'); } });
    const { deps, out } = baseDeps(fetchImpl, { env: { COUNCIL_TOKEN: SECRET_TOKEN, COUNCIL_RUNNER_CONFIG: cfgPath }, statFile: undefined });
    const res = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false }, deps);
    expect(res.code).toBe(0);
    expect(res.report.checks.find((c) => c.id === 'runner_config')?.status).toBe('warn');
    expect(res.report.checks.find((c) => c.id === 'runner_config')?.summary).toContain('0644');
    expect(res.report.checks.find((c) => c.id === 'local_ollama')?.status).toBe('skip');
    expect(out.join('\n')).not.toContain(RUNNER_SECRET);
  });

  it('guards --smoke behind explicit flag + authenticated token and fails closed on incomplete, malformed, or failing results', async () => {
    const { fetchImpl: noTokFetch, calls: noTokCalls } = makeMockFetch();
    expect((await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false, smoke: true }, baseDeps(noTokFetch, { env: {} }).deps)).code).toBe(1);
    expect(noTokCalls.some((c) => c.url.includes('smoke-providers'))).toBe(false);

    // Passing smoke covering all configured providers
    const { fetchImpl: okSmokeFetch } = makeMockFetch();
    expect((await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false, smoke: true }, baseDeps(okSmokeFetch).deps)).code).toBe(0);

    // Incomplete smoke results (missing configured openai) must fail
    const { fetchImpl: incompleteFetch } = makeMockFetch({ smoke: () => jsonRes({ workspaceId: 'personal', results: [{ provider: 'anthropic', source: 'direct', ok: true, latencyMs: 100 }] }) });
    const incompleteRes = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false, smoke: true }, baseDeps(incompleteFetch).deps);
    expect(incompleteRes.code).toBe(1);
    expect(incompleteRes.report.checks.find((c) => c.id === 'provider_smoke')?.summary).toContain('Incomplete');

    // Malformed entries must fail
    const { fetchImpl: badSmokeFetch } = makeMockFetch({ smoke: () => jsonRes({ workspaceId: 'personal', results: [null, { provider: 'anthropic', ok: 'yes' }] }) });
    expect((await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false, smoke: true }, baseDeps(badSmokeFetch).deps)).code).toBe(1);

    // Failing provider entry must fail with summary
    const { fetchImpl: failSmokeFetch, calls: smokeCalls } = makeMockFetch({
      smoke: () => jsonRes({ workspaceId: 'personal', results: [{ provider: 'anthropic', source: 'direct', ok: true, latencyMs: 110 }, { provider: 'openai', source: 'direct', ok: false, latencyMs: 420 }] }),
    });
    const smokeRes = await runDoctorCommand({ hubUrl: 'https://councilit.ai', explicitHub: false, smoke: true }, baseDeps(failSmokeFetch).deps);
    expect(smokeRes.code).toBe(1);
    expect(smokeCalls.some((c) => c.url.endsWith('/api/settings/smoke-providers') && c.method === 'POST')).toBe(true);
    expect(smokeRes.report.checks.find((c) => c.id === 'provider_smoke')?.summary).toContain('1/2 hosted provider(s) passed');
  });
});
