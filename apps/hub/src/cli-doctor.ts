import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { HUB_VERSION } from './mcp.js';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail' | 'info' | 'skip';
export interface DoctorCheck { id: string; name: string; status: DoctorCheckStatus; summary: string; detail?: string; }
export interface DoctorReport {
  ok: boolean; cliVersion: string; hubUrl: string; workspaceId: string; checkedAt: string;
  summary: Record<DoctorCheckStatus, number>; checks: DoctorCheck[];
}
export interface DoctorOptions {
  hubUrl: string; explicitHub: boolean; allowInsecureHttp?: boolean;
  token?: string; workspaceId?: string; smoke?: boolean; json?: boolean;
}
export interface DoctorDeps {
  env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; stdout?: (text: string) => void;
  nodeVersion?: string; cliVersion?: string; platform?: NodeJS.Platform; homeDir?: string;
  statFile?: (filePath: string) => Promise<{ mode: number; isFile: () => boolean } | null>;
  hasBinary?: (name: string, pathEnv: string) => boolean;
  hubTimeoutMs?: number; ollamaTimeoutMs?: number; smokeTimeoutMs?: number;
}

const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
const WORKSPACE_RE = /^[a-z0-9](?:[a-z0-9]|_(?=[a-z0-9])){0,31}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,20})?$/;
const SCHEMA_RE = /^\d{3}_[a-z0-9_]{1,64}$/;
const LOCAL_CLI_BINS = ['claude', 'agy', 'codex'] as const;
const CORE_PROVIDERS = ['anthropic', 'openai', 'google'] as const;
const KNOWN_PROVIDERS = new Set<string>([...CORE_PROVIDERS, 'xai']);
const SMOKE_SOURCES = new Set<string>(['direct', 'vercel_ai_gateway', 'openrouter']);
const KNOWN_SOURCES = new Set<string>([...SMOKE_SOURCES, 'none']);
const KNOWN_ERROR_CODES = new Set<string>(['unauthorized', 'forbidden', 'admin_required', 'invalid_workspace', 'forbidden_workspace', 'rate_limited']);
const MAX_BODY_BYTES = 1_048_576;
const STATUS_TAG: Record<DoctorCheckStatus, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', info: 'INFO', skip: 'SKIP' };

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

export function resolveHubUrl(raw: string, allowInsecureHttp: boolean): string {
  let p: URL;
  try { p = new URL(raw.trim()); } catch { throw new Error('Invalid hub URL.'); }
  if (p.username || p.password || p.search || p.hash) throw new Error('Hub URL must not contain credentials, query, or hash.');
  if (p.protocol !== 'https:' && p.protocol !== 'http:') throw new Error(`Unsupported hub URL scheme "${p.protocol}".`);
  const h = p.hostname.toLowerCase();
  if (p.protocol === 'http:' && h !== 'localhost' && h !== '127.0.0.1' && h !== '::1' && h !== '[::1]' && !allowInsecureHttp) {
    throw new Error(`Refusing insecure http:// hub URL "${p.origin}" for non-loopback host. Use https:// or pass --allow-insecure-http.`);
  }
  return p.toString().replace(/\/+$/, '');
}

export function validateLoopbackOllamaUrl(raw: string): { ok: true; origin: string } | { ok: false; error: string } {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { ok: false, error: 'Invalid COUNCIL_OLLAMA_HOST URL.' }; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash || (u.pathname !== '' && u.pathname !== '/')) {
    return { ok: false, error: 'COUNCIL_OLLAMA_HOST must be a plain loopback http/https origin without credentials or path.' };
  }
  const h = u.hostname.toLowerCase();
  if (h !== '127.0.0.1' && h !== '::1' && h !== '[::1]') {
    return { ok: false, error: `Non-loopback COUNCIL_OLLAMA_HOST "${u.hostname}" rejected (numeric 127.0.0.1 or [::1] only).` };
  }
  return { ok: true, origin: u.origin };
}

function defaultHasBinary(binName: string, pathEnv: string, platform: NodeJS.Platform): boolean {
  if (!binName || binName.includes('/') || binName.includes('\\')) return false;
  const exts = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of pathEnv.split(delimiter).map((d) => d.trim()).filter(Boolean)) {
    for (const ext of exts) {
      try {
        const p = join(dir, `${binName}${ext}`);
        if (statSync(p).isFile() && (platform === 'win32' || (accessSync(p, fsConstants.X_OK), true))) return true;
      } catch { /* missing or not executable */ }
    }
  }
  return false;
}

async function defaultStatFile(filePath: string): Promise<{ mode: number; isFile: () => boolean } | null> {
  try { const st = await lstat(filePath); return { mode: st.mode, isFile: () => st.isFile() }; }
  catch (e) { if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null; throw e; }
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declaredLen = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) { await res.body?.cancel().catch(() => {}); return null; }
  if (!res.body) { const b = new Uint8Array(await res.arrayBuffer()); return b.byteLength > maxBytes ? null : b; }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      if (!next.value) continue;
      if ((total += next.value.byteLength) > maxBytes) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, total);
}

function safeNetReason(err: unknown, timedOut: boolean, timeoutMs: number): string {
  if (timedOut) return `timed out after ${timeoutMs}ms`;
  const rec = isObj(err) ? err : null;
  const code = (rec && isObj(rec.cause) && typeof rec.cause.code === 'string' ? rec.cause.code : typeof rec?.code === 'string' ? rec.code : '');
  return /^[A-Z0-9_]{2,32}$/.test(code) ? `network error (${code})` : 'network error';
}

async function fetchJsonBounded(
  fetchImpl: typeof fetch, url: string, timeoutMs: number,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ ok: true; status: number; resOk: boolean; headers: Headers; json: Record<string, unknown> | null } | { ok: false; reason: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { method: init.method ?? 'GET', headers: init.headers, body: init.body, redirect: 'error', signal: controller.signal });
    const buf = await readBoundedBytes(res, MAX_BODY_BYTES);
    if (!buf) return { ok: false, reason: 'response exceeded size limit' };
    let json: Record<string, unknown> | null = null;
    try { const parsed = JSON.parse(Buffer.from(buf).toString('utf8')); if (isObj(parsed)) json = parsed; } catch { /* non-JSON */ }
    return { ok: true, status: res.status, resOk: res.ok, headers: res.headers, json };
  } catch (e) {
    return { ok: false, reason: safeNetReason(e, timedOut, timeoutMs) };
  } finally { clearTimeout(timer); }
}

const safeErrorCode = (json: Record<string, unknown> | null) =>
  typeof json?.error === 'string' && KNOWN_ERROR_CODES.has(json.error.trim()) ? json.error.trim() : '';

function formatDoctorText(report: DoctorReport): string {
  const s = report.summary;
  const rows = report.checks.flatMap((c) => [`  [${STATUS_TAG[c.status]}] ${c.name}: ${c.summary}`, ...(c.detail ? [`         ${c.detail}`] : [])]);
  return [`Council It Doctor (CLI v${report.cliVersion})`, `Hub: ${report.hubUrl} | Workspace: ${report.workspaceId}`, '', ...rows, '',
    `Result: ${report.ok ? 'OK' : 'FAILED'} (${s.pass} pass, ${s.warn} warn, ${s.fail} fail, ${s.info} info, ${s.skip} skip)`].join('\n');
}

export async function runDoctorCommand(opts: DoctorOptions, deps: DoctorDeps = {}): Promise<{ code: number; report: DoctorReport }> {
  const env = deps.env ?? process.env, fetchImpl = deps.fetchImpl ?? fetch;
  const out = deps.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const platform = deps.platform ?? process.platform, homeDir = deps.homeDir ?? homedir();
  const statFile = deps.statFile ?? defaultStatFile;
  const hasBinary = deps.hasBinary ?? ((n: string, p: string) => defaultHasBinary(n, p, platform));
  const cliVersion = (deps.cliVersion ?? HUB_VERSION).trim();
  const hubUrl = resolveHubUrl(opts.hubUrl, Boolean(opts.allowInsecureHttp));
  const workspaceId = (opts.workspaceId ?? 'personal').trim().toLowerCase() || 'personal';
  if (!WORKSPACE_RE.test(workspaceId)) throw new Error(`Invalid workspace "${workspaceId}".`);
  const checks: DoctorCheck[] = [];
  const add = (id: string, name: string, status: DoctorCheckStatus, summary: string, detail?: string) => {
    checks.push(detail ? { id, name, status, summary, detail } : { id, name, status, summary });
  };

  // 1. Node runtime (>= 22.0.0)
  const rawNode = (deps.nodeVersion ?? process.versions.node).trim().replace(/^v/, '');
  const nodeMajor = Number(rawNode.match(/^(\d+)\.\d+\.\d+/)?.[1] ?? '0');
  add('node_runtime', 'Node runtime', nodeMajor >= 22 ? 'pass' : 'fail',
    nodeMajor >= 22 ? `Node.js v${rawNode} (>= 22.0.0)` : `Node.js v${rawNode} is unsupported (requires >= 22.0.0)`);

  // 2. Hub reachability & /health
  const healthRes = await fetchJsonBounded(fetchImpl, `${hubUrl}/health`, deps.hubTimeoutMs ?? 8_000);
  let hubReachable = false;
  let hubVersion: string | undefined;
  if (!healthRes.ok) add('hub_health', 'Hub health', 'fail', `Hub unreachable (${healthRes.reason})`);
  else if (!healthRes.resOk || healthRes.json?.ok !== true || healthRes.json.service !== 'councilit-hub') add('hub_health', 'Hub health', 'fail', `Unhealthy or non-Hub /health response (HTTP ${healthRes.status})`);
  else {
    hubReachable = true;
    const rawSchema = typeof healthRes.json.schemaVersion === 'string' ? healthRes.json.schemaVersion.trim() : '';
    const schema = SCHEMA_RE.test(rawSchema) ? rawSchema : 'unknown';
    const rawVer = healthRes.headers.get('x-council-it-version')?.trim() || (typeof healthRes.json.version === 'string' ? healthRes.json.version.trim() : '');
    hubVersion = SEMVER_RE.test(rawVer) ? rawVer : undefined;
    add('hub_health', 'Hub health', 'pass', `Reachable (schema ${schema}${hubVersion ? `, hub v${hubVersion}` : ''})`);
  }
  if (!hubReachable) add('version_drift', 'Version alignment', 'skip', 'Skipped (Hub unreachable)');
  else if (!hubVersion) add('version_drift', 'Version alignment', 'info', `Local CLI v${cliVersion} (Hub did not report a version header)`);
  else if (hubVersion === cliVersion) add('version_drift', 'Version alignment', 'pass', `CLI v${cliVersion} matches Hub v${hubVersion}`);
  else add('version_drift', 'Version alignment', 'warn', `Version drift: CLI v${cliVersion} vs Hub v${hubVersion}`, 'Upgrade your local CLI/runner or redeploy Hub so versions match.');

  // 4. Auth & capabilities
  const explicitToken = opts.token?.trim() || env.COUNCIL_API_TOKEN?.trim() || env.COUNCIL_TOKEN?.trim() || '';
  const ownerFallback = (env.COUNCIL_OWNER_KEY ?? '').trim();
  const ownerBlocked = !explicitToken && Boolean(ownerFallback) && !opts.explicitHub;
  const effectiveToken = ownerBlocked ? '' : (explicitToken || ownerFallback);
  let authVerified = false;
  let authIsAdmin = false;
  let configuredProviders: string[] = [];
  if (ownerBlocked) {
    add('auth_capabilities', 'Auth & capabilities', 'fail', 'Refusing to send COUNCIL_OWNER_KEY to default public Hub.', 'Pass --token / set COUNCIL_TOKEN (or COUNCIL_API_TOKEN), or specify --hub / COUNCIL_HUB_URL.');
  } else if (!effectiveToken) {
    add('auth_capabilities', 'Auth & capabilities', 'warn', 'No auth token configured; skipped authenticated capabilities check.', 'Pass --token <token> or set COUNCIL_TOKEN / COUNCIL_API_TOKEN.');
  } else if (!hubReachable) {
    add('auth_capabilities', 'Auth & capabilities', 'skip', 'Skipped (Hub unhealthy/unreachable)');
  } else {
    const authHeaders = { Authorization: `Bearer ${effectiveToken}` };
    const meRes = await fetchJsonBounded(fetchImpl, `${hubUrl}/auth/me`, deps.hubTimeoutMs ?? 8_000, { headers: authHeaders });
    const meUser = meRes.ok && meRes.resOk && meRes.json?.authenticated === true && isObj(meRes.json.user) ? meRes.json.user : null;
    if (!meRes.ok) add('auth_capabilities', 'Auth & capabilities', 'fail', `Auth verification failed (${meRes.reason})`);
    else if (!meUser || typeof meUser.authMethod !== 'string') add('auth_capabilities', 'Auth & capabilities', 'fail', 'Token rejected by Hub (/auth/me).');
    else if (meUser.authMethod === 'dev_open') add('auth_capabilities', 'Auth & capabilities', 'fail', 'Hub has COUNCIL_DEV_OPEN_UI enabled (authMethod=dev_open); cannot verify token authenticity.');
    else {
      authIsAdmin = meUser.isAdmin === true;
      const capRes = await fetchJsonBounded(fetchImpl, `${hubUrl}/api/capabilities?workspace=${encodeURIComponent(workspaceId)}`, deps.hubTimeoutMs ?? 8_000, { headers: authHeaders });
      if (!capRes.ok) add('auth_capabilities', 'Auth & capabilities', 'fail', `Capabilities request failed (${capRes.reason})`);
      else if (capRes.status === 401 || capRes.status === 403 || !capRes.resOk || !capRes.json) {
        const code = safeErrorCode(capRes.json);
        add('auth_capabilities', 'Auth & capabilities', 'fail', `Authentication failed (HTTP ${capRes.status}${code ? `: ${code}` : ''})`);
      } else if (capRes.json.runnerStatus === undefined) {
        add('auth_capabilities', 'Auth & capabilities', 'fail', 'Token rejected by Hub (unauthenticated /api/capabilities response).');
      } else if (capRes.json.effectiveHostedModels === undefined) {
        add('auth_capabilities', 'Auth & capabilities', 'fail', `Workspace "${workspaceId}" is not authorized for this token.`);
      } else if (
        typeof capRes.json.runnerOnline !== 'boolean' || !isObj(capRes.json.runnerStatus) || typeof capRes.json.runnerStatus.online !== 'boolean'
        || !isObj(capRes.json.effectiveHostedModels) || !isObj(capRes.json.hostedProviders) || !isObj(capRes.json.hostedProviderSources)
        || !CORE_PROVIDERS.every((k) => typeof (capRes.json!.hostedProviders as Record<string, unknown>)[k] === 'boolean')
        || !Object.entries(capRes.json.hostedProviders).every(([k, v]) => KNOWN_PROVIDERS.has(k) && typeof v === 'boolean')
        || (capRes.json.xaiConfigured !== undefined && typeof capRes.json.xaiConfigured !== 'boolean')
        || (capRes.json.needsBootstrap !== undefined && typeof capRes.json.needsBootstrap !== 'boolean')
      ) {
        add('auth_capabilities', 'Auth & capabilities', 'fail', 'Malformed /api/capabilities payload from Hub.');
      } else {
        authVerified = true;
        const runnerOnline = capRes.json.runnerOnline, providers = capRes.json.hostedProviders, sources = capRes.json.hostedProviderSources;
        configuredProviders = Object.entries(providers).filter(([, v]) => v === true).map(([k]) => k);
        if (capRes.json.xaiConfigured === true && !configuredProviders.includes('xai')) configuredProviders.push('xai');
        const srcSummary = configuredProviders.map((p) => `${p}:${typeof sources[p] === 'string' && KNOWN_SOURCES.has(sources[p]) && sources[p] !== 'none' ? sources[p] : 'configured'}`);
        const needsBootstrap = capRes.json.needsBootstrap === true;
        const ready = !needsBootstrap && (runnerOnline || configuredProviders.length > 0);
        add('auth_capabilities', 'Auth & capabilities', ready ? 'pass' : 'warn',
          `Authenticated; runner ${runnerOnline ? 'online' : 'offline'}; ${configuredProviders.length} hosted provider(s)${needsBootstrap ? '; Hub needs bootstrap' : ''}`,
          srcSummary.length > 0 ? `Hosted sources: ${srcSummary.join(', ')}` : (runnerOnline ? undefined : 'Connect a local runner or configure a hosted provider for this workspace.'));
      }
    }
  }

  const configPath = env.COUNCIL_RUNNER_CONFIG_FILE?.trim() || env.COUNCIL_RUNNER_CONFIG?.trim()
    || join(homeDir, '.councilit', workspaceId !== 'personal' ? `runner-${workspaceId}.json` : 'runner.json');
  try {
    const st = await statFile(configPath);
    if (!st) add('runner_config', 'Runner config', 'info', `No local runner config at ${configPath} (optional)`);
    else if (!st.isFile()) add('runner_config', 'Runner config', 'warn', `Runner config path ${configPath} is not a regular file`);
    else if (platform === 'win32') add('runner_config', 'Runner config', 'pass', `Found ${configPath} (POSIX mode check skipped on Windows)`);
    else {
      const mode = st.mode & 0o777, octal = mode.toString(8).padStart(4, '0');
      add('runner_config', 'Runner config', (mode & 0o077) !== 0 ? 'warn' : 'pass',
        (mode & 0o077) !== 0 ? `Insecure permissions (${octal}) on ${configPath}; expected 0600` : `Found ${configPath} (mode ${octal})`,
        (mode & 0o077) !== 0 ? `Run: chmod 600 ${configPath}` : undefined);
    }
  } catch { add('runner_config', 'Runner config', 'warn', `Could not inspect runner config at ${configPath}`); }
  const foundBins = LOCAL_CLI_BINS.filter((b) => hasBinary(b, env.PATH ?? ''));
  const missingBins = LOCAL_CLI_BINS.filter((b) => !foundBins.includes(b));
  add('local_clis', 'Local CLIs', foundBins.length > 0 ? 'pass' : 'info', foundBins.length > 0
    ? `Found ${foundBins.length}/${LOCAL_CLI_BINS.length}: ${foundBins.join(', ')}${missingBins.length ? ` (missing: ${missingBins.join(', ')})` : ''}`
    : `No local subscription CLIs found in PATH (checked: ${LOCAL_CLI_BINS.join(', ')})`);

  // 7. Local Ollama numeric loopback check
  const ollamaCheck = validateLoopbackOllamaUrl((env.COUNCIL_OLLAMA_HOST ?? '').trim() || DEFAULT_OLLAMA_HOST);
  if (!ollamaCheck.ok) add('local_ollama', 'Local Ollama', 'fail', ollamaCheck.error);
  else {
    const tagsRes = await fetchJsonBounded(fetchImpl, `${ollamaCheck.origin}/api/tags`, deps.ollamaTimeoutMs ?? 2_000);
    if (!tagsRes.ok) add('local_ollama', 'Local Ollama', 'skip', `Not running at ${ollamaCheck.origin} (optional)`);
    else if (!tagsRes.resOk) add('local_ollama', 'Local Ollama', 'warn', `Ollama at ${ollamaCheck.origin} returned HTTP ${tagsRes.status}`);
    else if (!Array.isArray(tagsRes.json?.models)) add('local_ollama', 'Local Ollama', 'warn', `Unexpected non-Ollama response at ${ollamaCheck.origin}/api/tags (missing models array)`);
    else add('local_ollama', 'Local Ollama', 'pass', `Reachable at ${ollamaCheck.origin} (${tagsRes.json.models.length} model(s))`);
  }

  // 8. Opt-in paid provider smoke check (--smoke + verified non-dev_open admin token only)
  if (!opts.smoke) add('provider_smoke', 'Provider smoke', 'skip', 'Skipped (pass --smoke to probe hosted providers)');
  else if (!effectiveToken || !authVerified || !authIsAdmin) add('provider_smoke', 'Provider smoke', 'fail', '--smoke requires a verified Hub admin token (dev_open or non-admin rejected).');
  else {
    const smokeRes = await fetchJsonBounded(fetchImpl, `${hubUrl}/api/settings/smoke-providers`, deps.smokeTimeoutMs ?? 30_000, {
      method: 'POST', headers: { Authorization: `Bearer ${effectiveToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceId }),
    });
    if (!smokeRes.ok) add('provider_smoke', 'Provider smoke', 'fail', `Provider smoke request failed (${smokeRes.reason})`);
    else if (smokeRes.status === 429) add('provider_smoke', 'Provider smoke', 'fail', 'Provider smoke rate-limited (HTTP 429); retry shortly.');
    else if (!smokeRes.resOk || !Array.isArray(smokeRes.json?.results)) {
      const code = safeErrorCode(smokeRes.json);
      add('provider_smoke', 'Provider smoke', 'fail', `Provider smoke failed (HTTP ${smokeRes.status}${code ? `: ${code}` : ''})`);
    } else if (smokeRes.json.workspaceId !== workspaceId) {
      add('provider_smoke', 'Provider smoke', 'fail', 'Provider smoke returned mismatched workspace.');
    } else {
      const rawRows = smokeRes.json.results as unknown[];
      const seen = new Set<string>();
      const valid = rawRows.every((r): r is Record<string, unknown> =>
        isObj(r) && typeof r.provider === 'string' && KNOWN_PROVIDERS.has(r.provider)
        && typeof r.source === 'string' && SMOKE_SOURCES.has(r.source)
        && r.mode === 'json' && typeof r.model === 'string' && r.model.trim().length > 0
        && typeof r.ok === 'boolean' && typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs) && r.latencyMs >= 0
        && typeof r.detail === 'string' && !seen.has(r.provider) && Boolean(seen.add(r.provider)));
      const missing = configuredProviders.filter((p) => !seen.has(p));
      if (!valid) add('provider_smoke', 'Provider smoke', 'fail', 'Provider smoke returned malformed or duplicate result entries.');
      else if (missing.length > 0) add('provider_smoke', 'Provider smoke', 'fail', `Incomplete provider smoke results (missing: ${missing.join(', ')})`);
      else if (rawRows.length === 0) add('provider_smoke', 'Provider smoke', 'warn', 'No hosted providers configured to smoke-test.');
      else {
        const rows = rawRows as Array<Record<string, unknown>>;
        const passed = rows.filter((r) => r.ok === true).length;
        const detail = rows.map((r) => `${String(r.provider)}:${r.ok === true ? 'pass' : 'fail'}(${String(r.source)},${String(r.latencyMs)}ms)`).join(', ');
        add('provider_smoke', 'Provider smoke', passed === rows.length ? 'pass' : 'fail', `${passed}/${rows.length} hosted provider(s) passed smoke check`, detail);
      }
    }
  }

  const summary: Record<DoctorCheckStatus, number> = { pass: 0, warn: 0, fail: 0, info: 0, skip: 0 };
  for (const c of checks) summary[c.status] += 1;
  const report: DoctorReport = { ok: summary.fail === 0, cliVersion, hubUrl, workspaceId, checkedAt: new Date().toISOString(), summary, checks };
  out(opts.json ? JSON.stringify(report, null, 2) : formatDoctorText(report));
  return { code: report.ok ? 0 : 1, report };
}
