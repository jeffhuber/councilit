import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { z } from 'zod';
import { HUB_VERSION } from './mcp.js';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail' | 'info' | 'skip';
export interface DoctorCheck { id: string; name: string; status: DoctorCheckStatus; summary: string; detail?: string; }
export interface DoctorReport { ok: boolean; cliVersion: string; hubUrl: string; workspaceId: string; checkedAt: string; summary: Record<DoctorCheckStatus, number>; checks: DoctorCheck[]; }
export interface DoctorOptions { hubUrl: string; explicitHub: boolean; allowInsecureHttp?: boolean; token?: string; workspaceId?: string; smoke?: boolean; json?: boolean; }
export interface DoctorDeps {
  env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; stdout?: (text: string) => void;
  nodeVersion?: string; cliVersion?: string; platform?: NodeJS.Platform; homeDir?: string;
  statFile?: (filePath: string) => Promise<{ mode: number; isFile: () => boolean } | null>;
  hasBinary?: (name: string, pathEnv: string) => boolean; hubTimeoutMs?: number; ollamaTimeoutMs?: number; smokeTimeoutMs?: number;
}

const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
const WORKSPACE_RE = /^[a-z0-9](?:[a-z0-9]|_(?=[a-z0-9])){0,31}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,20})?$/;
const SCHEMA_RE = /^\d{3}_[a-z0-9_]{1,64}$/;
const LOCAL_CLI_BINS = ['claude', 'agy', 'codex'] as const;
const CORE_PROVIDERS = ['anthropic', 'openai', 'google'] as const;
const ProviderSourceSchema = z.enum(['direct', 'vercel_ai_gateway', 'openrouter', 'none']);
const NonEmptyStr = z.string().trim().min(1);
const AuthMeSchema = z.object({
  authenticated: z.literal(true),
  user: z.object({ isAdmin: z.boolean(), authMethod: z.literal('owner_key') }),
});
const CapabilitiesSchema = z.object({
  needsBootstrap: z.boolean(),
  runnerOnline: z.boolean(),
  runnerStatus: z.object({ online: z.boolean() }),
  effectiveHostedModels: z.object({ anthropic: NonEmptyStr, openai: NonEmptyStr, google: NonEmptyStr }),
  hostedProviders: z.object({ anthropic: z.boolean(), openai: z.boolean(), google: z.boolean() }).strict(),
  hostedProviderSources: z.object({ anthropic: ProviderSourceSchema, openai: ProviderSourceSchema, google: ProviderSourceSchema }).strict(),
  xaiConfigured: z.boolean().optional(),
  xaiAutoEnabled: z.boolean().optional(),
  xaiModel: NonEmptyStr.optional(),
}).refine((d) => {
  const gw = new Set(CORE_PROVIDERS.map((p) => d.hostedProviderSources[p]).filter((s) => s === 'vercel_ai_gateway' || s === 'openrouter'));
  const xaiOk = d.xaiConfigured ? (Boolean(d.xaiModel) && typeof d.xaiAutoEnabled === 'boolean') : (d.xaiModel === undefined && d.xaiAutoEnabled === undefined);
  const hasGw = gw.size > 0 || (d.xaiConfigured === true && d.xaiAutoEnabled === false);
  const gwOk = !hasGw || (gw.size <= 1 && CORE_PROVIDERS.every((p) => d.hostedProviderSources[p] !== 'none') && d.xaiConfigured === true);
  return d.runnerOnline === d.runnerStatus.online && CORE_PROVIDERS.every((p) => d.hostedProviders[p] === (d.hostedProviderSources[p] !== 'none')) && xaiOk && gwOk;
});
const OAuthMetaSchema = z.object({
  issuer: NonEmptyStr,
  authorization_endpoint: NonEmptyStr,
  token_endpoint: NonEmptyStr,
  registration_endpoint: NonEmptyStr,
  response_types_supported: z.array(z.string()).refine((a) => a.includes('code')),
  grant_types_supported: z.array(z.string()).refine((a) => a.includes('authorization_code')),
  code_challenge_methods_supported: z.array(z.string()).refine((a) => a.includes('S256')),
  token_endpoint_auth_methods_supported: z.array(z.string()).refine((a) => a.includes('none')),
}).refine((d) => {
  try {
    const iss = new URL(d.issuer);
    if ((iss.protocol !== 'https:' && iss.protocol !== 'http:') || iss.username || iss.password || iss.search || iss.hash) return false;
    const base = d.issuer.replace(/\/+$/, '');
    return d.authorization_endpoint === `${base}/oauth/authorize` && d.token_endpoint === `${base}/oauth/token` && d.registration_endpoint === `${base}/oauth/register`;
  } catch { return false; }
});
const OllamaTagsSchema = z.object({ models: z.array(z.object({ name: NonEmptyStr })) });
const SmokeRowSchema = z.object({
  provider: z.enum(['anthropic', 'openai', 'google', 'xai']),
  source: z.enum(['direct', 'vercel_ai_gateway', 'openrouter']),
  mode: z.literal('json'),
  model: NonEmptyStr,
  ok: z.boolean(),
  latencyMs: z.number().finite().min(0),
  detail: z.string(),
});
const KNOWN_ERROR_CODES = new Set(['unauthorized', 'forbidden', 'admin_required', 'invalid_workspace', 'forbidden_workspace', 'rate_limited']);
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

export function isAllowedOAuthIssuer(hubUrl: string, issuer: string): boolean {
  const normalizedHub = hubUrl.trim().replace(/\/+$/, '');
  const normalizedIssuer = issuer.trim().replace(/\/+$/, '');
  if (!normalizedHub || !normalizedIssuer) return false;
  let u: URL;
  try { u = new URL(normalizedHub); } catch { return false; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.search || u.hash) return false;
  if (normalizedIssuer === u.toString().replace(/\/+$/, '')) return true;
  if (u.protocol !== 'https:' || u.port || (u.pathname !== '' && u.pathname !== '/')) return false;
  const host = u.hostname.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (!host || !host.includes('.') || host.endsWith('.') || host === 'localhost' || host.endsWith('.localhost') || isIP(bareHost) !== 0 || host.startsWith('mcp.')) {
    return false;
  }
  return normalizedIssuer === `https://mcp.${host}`;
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
    if (timedOut) return { ok: false, reason: `timed out after ${timeoutMs}ms` };
    const rec = isObj(e) ? e : null;
    const code = (rec && isObj(rec.cause) && typeof rec.cause.code === 'string' ? rec.cause.code : typeof rec?.code === 'string' ? rec.code : '');
    return { ok: false, reason: /^[A-Z0-9_]{2,32}$/.test(code) ? `network error (${code})` : 'network error' };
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
  const env = deps.env ?? process.env, fetchImpl = deps.fetchImpl ?? fetch, hubTimeoutMs = deps.hubTimeoutMs ?? 8_000;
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

  // 2. Hub /health & optional version alignment
  const healthRes = await fetchJsonBounded(fetchImpl, `${hubUrl}/health`, hubTimeoutMs);
  let hubReachable = false, hubVersion: string | undefined;
  if (!healthRes.ok) add('hub_health', 'Hub health', 'fail', `Hub unreachable (${healthRes.reason})`);
  else if (!healthRes.resOk || healthRes.json?.ok !== true || healthRes.json.service !== 'councilit-hub') {
    add('hub_health', 'Hub health', 'fail', `Unhealthy or non-Hub /health response (HTTP ${healthRes.status})`);
  } else {
    hubReachable = true;
    const rawSchema = typeof healthRes.json.schemaVersion === 'string' ? healthRes.json.schemaVersion.trim() : '';
    const schema = SCHEMA_RE.test(rawSchema) ? rawSchema : 'unknown';
    const rawVer = healthRes.headers.get('x-council-it-version')?.trim() ?? '';
    hubVersion = SEMVER_RE.test(rawVer) ? rawVer : undefined;
    add('hub_health', 'Hub health', 'pass', `Reachable (schema ${schema}${hubVersion ? `, hub v${hubVersion}` : ''})`);
  }
  if (!hubReachable) add('version_drift', 'Version alignment', 'skip', 'Skipped (Hub unreachable)');
  else if (!hubVersion) add('version_drift', 'Version alignment', 'info', `Local CLI v${cliVersion} (Hub did not report a version header)`);
  else if (hubVersion === cliVersion) add('version_drift', 'Version alignment', 'pass', `CLI v${cliVersion} matches Hub v${hubVersion}`);
  else add('version_drift', 'Version alignment', 'warn', `Version drift: CLI v${cliVersion} vs Hub v${hubVersion}`, 'Upgrade your local CLI/runner or redeploy Hub so versions match.');

  // 3. OAuth 2.1 DCR discovery (/.well-known/oauth-authorization-server)
  if (!hubReachable) add('oauth_discovery', 'OAuth discovery', 'skip', 'Skipped (Hub unreachable)');
  else {
    const oauthRes = await fetchJsonBounded(fetchImpl, `${hubUrl}/.well-known/oauth-authorization-server`, hubTimeoutMs);
    const parsedOAuth = oauthRes.ok && oauthRes.resOk ? OAuthMetaSchema.safeParse(oauthRes.json) : null;
    if (!oauthRes.ok) add('oauth_discovery', 'OAuth discovery', 'fail', `OAuth discovery request failed (${oauthRes.reason})`);
    else if (!parsedOAuth?.success || !isAllowedOAuthIssuer(hubUrl, parsedOAuth.data.issuer)) add('oauth_discovery', 'OAuth discovery', 'fail', `Invalid or mismatched OAuth 2.1 metadata (HTTP ${oauthRes.status})`);
    else add('oauth_discovery', 'OAuth discovery', 'pass', `OAuth 2.1 DCR ready (${parsedOAuth.data.issuer})`);
  }

  // 4. Bearer-token auth (/auth/me -> owner_key) & /api/capabilities
  const addAuth = (status: DoctorCheckStatus, summary: string, detail?: string) => add('auth_capabilities', 'Auth & capabilities', status, summary, detail);
  const explicitToken = opts.token?.trim() || env.COUNCIL_API_TOKEN?.trim() || env.COUNCIL_TOKEN?.trim() || '';
  const ownerFallback = (env.COUNCIL_OWNER_KEY ?? '').trim();
  const ownerBlocked = !explicitToken && Boolean(ownerFallback) && !opts.explicitHub;
  const effectiveToken = ownerBlocked ? '' : (explicitToken || ownerFallback);
  const authResult = await (async (): Promise<{ caps: z.infer<typeof CapabilitiesSchema> | null; isAdmin: boolean }> => {
    if (ownerBlocked) { addAuth('fail', 'Refusing to send COUNCIL_OWNER_KEY to default public Hub.', 'Pass --token / set COUNCIL_TOKEN (or COUNCIL_API_TOKEN), or specify --hub / COUNCIL_HUB_URL.'); return { caps: null, isAdmin: false }; }
    if (!effectiveToken) { addAuth('warn', 'No auth token configured; skipped authenticated capabilities check.', 'Pass --token <token> or set COUNCIL_TOKEN / COUNCIL_API_TOKEN.'); return { caps: null, isAdmin: false }; }
    if (!hubReachable) { addAuth('skip', 'Skipped (Hub unhealthy/unreachable)'); return { caps: null, isAdmin: false }; }
    const authHeaders = { Authorization: `Bearer ${effectiveToken}` };
    const meRes = await fetchJsonBounded(fetchImpl, `${hubUrl}/auth/me`, hubTimeoutMs, { headers: authHeaders });
    const parsedMe = meRes.ok && meRes.resOk ? AuthMeSchema.safeParse(meRes.json) : null;
    if (!meRes.ok) { addAuth('fail', `Auth verification failed (${meRes.reason})`); return { caps: null, isAdmin: false }; }
    if (!parsedMe?.success) { addAuth('fail', 'Bearer token rejected or non-owner_key /auth/me response from Hub.'); return { caps: null, isAdmin: false }; }
    const capRes = await fetchJsonBounded(fetchImpl, `${hubUrl}/api/capabilities?workspace=${encodeURIComponent(workspaceId)}`, hubTimeoutMs, { headers: authHeaders });
    if (!capRes.ok) { addAuth('fail', `Capabilities request failed (${capRes.reason})`); return { caps: null, isAdmin: false }; }
    if (!capRes.resOk || !capRes.json) { addAuth('fail', `Authentication failed (HTTP ${capRes.status}${safeErrorCode(capRes.json) ? `: ${safeErrorCode(capRes.json)}` : ''})`); return { caps: null, isAdmin: false }; }
    if (capRes.json.runnerStatus === undefined) { addAuth('fail', 'Token rejected by Hub (unauthenticated /api/capabilities response).'); return { caps: null, isAdmin: false }; }
    if (capRes.json.effectiveHostedModels === undefined) { addAuth('fail', `Workspace "${workspaceId}" is not authorized for this token.`); return { caps: null, isAdmin: false }; }
    const parsedCaps = CapabilitiesSchema.safeParse(capRes.json);
    if (!parsedCaps.success) { addAuth('fail', 'Malformed /api/capabilities payload from Hub.'); return { caps: null, isAdmin: false }; }
    const caps = parsedCaps.data;
    const hostedCount = Object.values(caps.hostedProviders).filter(Boolean).length + (caps.xaiConfigured ? 1 : 0);
    const ready = !caps.needsBootstrap && (caps.runnerOnline || hostedCount > 0);
    addAuth(ready ? 'pass' : 'warn',
      `Authenticated; runner ${caps.runnerOnline ? 'online' : 'offline'}; ${hostedCount} hosted provider(s)${caps.needsBootstrap ? '; Hub needs bootstrap' : ''}`,
      ready ? undefined : 'Connect a local runner or configure a hosted provider for this workspace.');
    return { caps, isAdmin: parsedMe.data.user.isAdmin };
  })();

  // 4. Local runner config permissions (metadata only, never reads contents)
  const configPath = env.COUNCIL_RUNNER_CONFIG_FILE?.trim() || join(homeDir, '.councilit', workspaceId !== 'personal' ? `runner-${workspaceId}.json` : 'runner.json');
  try {
    const st = await statFile(configPath);
    if (!st) add('runner_config', 'Runner config', 'info', `No local runner config at ${configPath} (optional)`);
    else if (!st.isFile()) add('runner_config', 'Runner config', 'warn', `Runner config path ${configPath} is not a regular file`);
    else if (platform === 'win32') add('runner_config', 'Runner config', 'pass', `Found ${configPath} (POSIX mode check skipped on Windows)`);
    else {
      const mode = st.mode & 0o777, octal = mode.toString(8).padStart(4, '0'), insecure = (mode & 0o077) !== 0;
      add('runner_config', 'Runner config', insecure ? 'warn' : 'pass', insecure ? `Insecure permissions (${octal}) on ${configPath}; expected 0600` : `Found ${configPath} (mode ${octal})`, insecure ? `Run: chmod 600 ${configPath}` : undefined);
    }
  } catch { add('runner_config', 'Runner config', 'warn', `Could not inspect runner config at ${configPath}`); }

  // 5. Local subscription CLIs & loopback-only Ollama
  const foundBins = LOCAL_CLI_BINS.filter((b) => hasBinary(b, env.PATH ?? ''));
  const missingBins = LOCAL_CLI_BINS.filter((b) => !foundBins.includes(b));
  add('local_clis', 'Local CLIs', foundBins.length > 0 ? 'pass' : 'info', foundBins.length > 0
    ? `Found ${foundBins.length}/${LOCAL_CLI_BINS.length}: ${foundBins.join(', ')}${missingBins.length ? ` (missing: ${missingBins.join(', ')})` : ''}`
    : `No local subscription CLIs found in PATH (checked: ${LOCAL_CLI_BINS.join(', ')})`);

  const ollamaCheck = validateLoopbackOllamaUrl((env.COUNCIL_OLLAMA_HOST ?? '').trim() || DEFAULT_OLLAMA_HOST);
  if (!ollamaCheck.ok) add('local_ollama', 'Local Ollama', 'fail', ollamaCheck.error);
  else {
    const tagsRes = await fetchJsonBounded(fetchImpl, `${ollamaCheck.origin}/api/tags`, deps.ollamaTimeoutMs ?? 2_000);
    const parsedTags = tagsRes.ok && tagsRes.resOk ? OllamaTagsSchema.safeParse(tagsRes.json) : null;
    if (!tagsRes.ok) add('local_ollama', 'Local Ollama', 'skip', `Not running at ${ollamaCheck.origin} (optional)`);
    else if (!tagsRes.resOk) add('local_ollama', 'Local Ollama', 'warn', `Ollama at ${ollamaCheck.origin} returned HTTP ${tagsRes.status}`);
    else if (!parsedTags?.success) add('local_ollama', 'Local Ollama', 'warn', `Unexpected non-Ollama response at ${ollamaCheck.origin}/api/tags (malformed models list)`);
    else add('local_ollama', 'Local Ollama', 'pass', `Reachable at ${ollamaCheck.origin} (${parsedTags.data.models.length} model(s))`);
  }

  // 6. Opt-in hosted provider smoke check (--smoke; trusts authenticated Hub routing, verifies configured vendors and models)
  const addSmoke = (status: DoctorCheckStatus, summary: string, detail?: string) => add('provider_smoke', 'Provider smoke', status, summary, detail);
  await (async () => {
    if (!opts.smoke) return addSmoke('skip', 'Skipped (pass --smoke to probe hosted providers)');
    if (!effectiveToken || !authResult.caps || !authResult.isAdmin) return addSmoke('fail', '--smoke requires a verified owner_key Hub admin token.');
    const smokeRes = await fetchJsonBounded(fetchImpl, `${hubUrl}/api/settings/smoke-providers`, deps.smokeTimeoutMs ?? 30_000, {
      method: 'POST', headers: { Authorization: `Bearer ${effectiveToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceId }),
    });
    if (!smokeRes.ok) return addSmoke('fail', `Provider smoke request failed (${smokeRes.reason})`);
    if (!smokeRes.resOk || !Array.isArray(smokeRes.json?.results)) return addSmoke('fail', `Provider smoke failed (HTTP ${smokeRes.status}${safeErrorCode(smokeRes.json) ? `: ${safeErrorCode(smokeRes.json)}` : ''})`);
    if (smokeRes.json.workspaceId !== workspaceId) return addSmoke('fail', 'Provider smoke returned mismatched workspace.');
    const parsedRows = z.array(SmokeRowSchema).safeParse(smokeRes.json.results);
    if (!parsedRows.success) return addSmoke('fail', 'Provider smoke returned malformed result entries.');
    const rows = parsedRows.data, byProvider = new Map(rows.map((r) => [r.provider, r]));
    if (byProvider.size !== rows.length) return addSmoke('fail', 'Provider smoke returned duplicate provider entries.');
    if (rows.length === 0) return addSmoke('fail', 'No hosted providers configured or returned by smoke check.');
    const caps = authResult.caps;
    const activeGw = CORE_PROVIDERS.map((p) => caps.hostedProviderSources[p]).find((s) => s === 'vercel_ai_gateway' || s === 'openrouter');
    const xaiRow = byProvider.get('xai');
    const xaiMismatch = caps.xaiConfigured
      ? (!xaiRow || xaiRow.model !== caps.xaiModel || (caps.xaiAutoEnabled ? xaiRow.source !== 'direct' : (activeGw ? xaiRow.source !== activeGw : xaiRow.source === 'direct')))
      : Boolean(xaiRow);
    const mismatch = CORE_PROVIDERS.some((p) => {
      const src = caps.hostedProviderSources[p], row = byProvider.get(p);
      return src === 'none' ? Boolean(row) : (!row || row.source !== src || row.model !== caps.effectiveHostedModels[p]);
    }) || xaiMismatch;
    if (mismatch) return addSmoke('fail', 'Provider smoke results did not match configured workspace providers.');
    const passed = rows.filter((r) => r.ok).length;
    addSmoke(passed === rows.length ? 'pass' : 'fail', `${passed}/${rows.length} hosted provider(s) passed smoke check`,
      rows.map((r) => `${r.provider}:${r.ok ? 'pass' : 'fail'}(${r.source},${r.latencyMs}ms)`).join(', '));
  })();

  const summary: Record<DoctorCheckStatus, number> = { pass: 0, warn: 0, fail: 0, info: 0, skip: 0 };
  for (const c of checks) summary[c.status] += 1;
  const report: DoctorReport = { ok: summary.fail === 0, cliVersion, hubUrl, workspaceId, checkedAt: new Date().toISOString(), summary, checks };
  out(opts.json ? JSON.stringify(report, null, 2) : formatDoctorText(report));
  return { code: report.ok ? 0 : 1, report };
}
