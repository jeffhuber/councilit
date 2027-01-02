import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import { WORKSPACE_ID_PATTERN } from '@councilit/shared';
import WebSocket from 'ws';
import { isExecutableInPath, probeLocalCapabilities, validateLoopbackOllamaHost } from './ollama.js';
import {
  getRunnerConfigPath, isCodexSubscriptionAuthJson, loadPairedRunnerConfig, resolveCodexSourceHome,
  resolveRunnerRuntimeConfig, safeUrlOrigin, toWorkspaceEnvSegment, type PairedRunnerConfig,
} from './pair.js';

export type RunnerDoctorStatus = 'pass' | 'warn' | 'fail';
export interface RunnerDoctorCheck { id: string; label: string; status: RunnerDoctorStatus; summary: string; detail?: string; }
export interface RunnerDoctorReport { ok: boolean; exitCode: 0 | 1; runnerVersion: string; workspaceId: string; hubHttpUrl: string; checks: RunnerDoctorCheck[]; }
export interface RunnerWsAuthProbeResult { ok: boolean; reason?: string; }

export interface RunnerDoctorDeps {
  env?: NodeJS.ProcessEnv; nodeVersion?: string; runnerVersion?: string; platform?: NodeJS.Platform; configPath?: string;
  fetchImpl?: typeof fetch; probeCapabilities?: typeof probeLocalCapabilities;
  probeWsAuth?: (hubWsUrl: string, token: string, workspaceId: string) => Promise<RunnerWsAuthProbeResult>;
  fetchOllamaTags?: (origin: string, timeoutMs: number) => Promise<{ status: number; body: string }>;
  isExecutable?: (binName: string, pathEnv?: string) => boolean;
  statMode?: (filePath: string) => number | null; fileExists?: (filePath: string) => boolean;
  dirReadable?: (dirPath: string) => boolean;
  readTextFile?: (filePath: string) => string | null; loadPairedConfig?: (filePath?: string) => PairedRunnerConfig | null;
  writeStdout?: (line: string) => void;
}

const HUB_HEALTH_TIMEOUT_MS = 8_000;
const WS_PROBE_TIMEOUT_MS = 5_000;
const MAX_HEALTH_BODY_BYTES = 64 * 1024;
const isLoopbackHost = (h: string): boolean => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(h.toLowerCase());
const normVer = (v: string): string => v.trim().replace(/^v/i, '').trim();
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const defaultStatMode = (p: string): number | null => { try { const st = statSync(p); return st.isFile() ? st.mode & 0o777 : null; } catch { return null; } };
const defaultDirReadable = (p: string): boolean => { try { accessSync(p, fsConstants.R_OK | fsConstants.X_OK); return statSync(p).isDirectory(); } catch { return false; } };
const defaultReadTextFile = (p: string): string | null => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

function normPath(p?: string): string | null {
  if (!p?.trim()) return null;
  let cur = resolvePath(p.trim());
  const tail: string[] = [];
  for (;;) {
    try { return join(realpathSync(cur), ...tail.reverse()); } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolvePath(p.trim());
      tail.push(basename(cur)); cur = parent;
    }
  }
}

function readRunnerPackageVersion(): string {
  try {
    const v = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }).version;
    if (typeof v === 'string' && v.trim()) return v.trim();
  } catch { /* fallback */ }
  return 'unknown';
}

function codexAuthFingerprints(raw: string): string[] {
  const fps = [`raw:${sha256(raw.trim())}`];
  try {
    const t = (JSON.parse(raw) as { tokens?: Record<string, unknown> })?.tokens;
    if (t && typeof t === 'object' && !Array.isArray(t)) {
      for (const k of ['access_token', 'refresh_token', 'id_token', 'account_id'] as const) {
        if (typeof t[k] === 'string' && t[k].trim()) fps.push(`${k}:${sha256(t[k].trim())}`);
      }
    }
  } catch { /* raw hash suffices */ }
  return fps;
}

export async function defaultProbeRunnerWsAuth(
  hubWsUrl: string, token: string, workspaceId: string, timeoutMs = WS_PROBE_TIMEOUT_MS,
): Promise<RunnerWsAuthProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocket | undefined;
    const finish = (res: RunnerWsAuthProbeResult) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      try { ws?.terminate(); } catch { /* ignore */ }
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: `Hub WS auth probe timed out after ${timeoutMs}ms.` }), timeoutMs);
    timer.unref?.();
    try {
      ws = new WebSocket(hubWsUrl, {
        headers: { Authorization: `Bearer ${token}`, 'X-Runner-Workspace': workspaceId, 'X-Runner-Probe': '1' },
        handshakeTimeout: timeoutMs,
      });
    } catch { finish({ ok: false, reason: 'Failed to initialize runner WebSocket probe.' }); return; }
    ws.once('unexpected-response', (_req, res) => finish({ ok: false, reason: `Hub WS handshake rejected (HTTP ${res.statusCode ?? 'error'}).` }));
    ws.once('error', () => finish({ ok: false, reason: 'Runner WS connection error while probing Hub auth.' }));
    ws.once('close', (code, reasonBuf) => {
      const reason = reasonBuf.toString('utf8').trim();
      if ((code === 1000 && reason === 'Runner auth verified') || (code === 4001 && reason === 'Runner already connected for workspace')) {
        finish({ ok: true });
      } else if (code === 1008) {
        finish({ ok: false, reason: 'Runner credentials rejected by Hub (unauthorized, revoked, or workspace mismatch).' });
      } else if (code === 1011) {
        finish({ ok: false, reason: 'Hub reported an internal runner auth error (close 1011).' });
      } else {
        finish({ ok: false, reason: `Hub closed runner WS without confirming auth (close ${code}).` });
      }
    });
  });
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const len = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(len) && len > maxBytes) throw new Error(`Hub /health response exceeded ${maxBytes} bytes.`);
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`Hub /health response exceeded ${maxBytes} bytes.`);
    return text;
  }
  const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    const buf = Buffer.from(chunk);
    if ((total += buf.length) > maxBytes) throw new Error(`Hub /health response exceeded ${maxBytes} bytes.`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function parseDoctorArgs(argv: string[]): { json: boolean; workspace?: string } {
  let json = false, workspace: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!, readVal = (flag: string) => (arg === flag ? argv[++i] : arg.slice(flag.length + 1));
    if (arg === '--json') json = true;
    else if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const val = readVal('--workspace')?.trim().toLowerCase() ?? '';
      if (!val || !WORKSPACE_ID_PATTERN.test(val)) throw new Error('--workspace requires a valid workspace ID (lowercase letters/digits with optional single interior underscores).');
      workspace = val;
    } else {
      const flag = arg.split('=')[0]!;
      throw new Error(`Unknown option: ${flag.startsWith('-') ? flag : '<unexpected-argument>'}`);
    }
  }
  return { json, workspace };
}

async function checkHubHealth(
  rawHubHttp: string, parsedHubUrl: URL | null, sanitizedHubHttpUrl: string, rawHubWs: string, runnerVersion: string, fetchImpl: typeof fetch,
): Promise<RunnerDoctorCheck> {
  const make = (status: RunnerDoctorStatus, summary: string, detail?: string): RunnerDoctorCheck =>
    ({ id: 'hub_health', label: 'Hub reachability', status, summary, ...(detail ? { detail } : {}) });
  const hasExtras = (u: URL) => Boolean(u.username || u.password || u.search || u.hash);
  const tryUrl = (raw: string): URL | null => { try { return raw ? new URL(raw) : null; } catch { return null; } };
  if (rawHubHttp !== rawHubHttp.trim() || rawHubHttp.endsWith('/')) return make('fail', 'Hub HTTP URL must not have leading/trailing whitespace or a trailing slash.');
  if (!parsedHubUrl) return make('fail', 'Invalid Hub HTTP URL.');
  if (hasExtras(parsedHubUrl)) return make('fail', 'Hub HTTP URL must not contain credentials, query strings, or fragments.');
  if (parsedHubUrl.protocol !== 'https:' && !(parsedHubUrl.protocol === 'http:' && isLoopbackHost(parsedHubUrl.hostname))) {
    return make('fail', `Refusing plaintext http:// Hub URL for non-loopback host '${parsedHubUrl.hostname}' (use https://).`);
  }
  if (rawHubWs !== rawHubWs.trim()) return make('fail', 'Hub WebSocket URL must not have leading/trailing whitespace.');
  const parsedWsUrl = tryUrl(rawHubWs);
  if (!parsedWsUrl) return make('fail', 'Invalid Hub WebSocket URL (COUNCIL_HUB_WS_URL / paired hubWsUrl).');
  if (hasExtras(parsedWsUrl)) return make('fail', 'Hub WebSocket URL must not contain credentials, query strings, or fragments.');
  const expectedWsProto = parsedHubUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  if (parsedWsUrl.protocol !== expectedWsProto) {
    return make('fail', `Hub WS protocol '${parsedWsUrl.protocol}' does not match Hub HTTP protocol '${parsedHubUrl.protocol}' (expected '${expectedWsProto}').`);
  }
  const expectedWsPath = `${parsedHubUrl.pathname.replace(/\/+$/, '')}/ws/runner`;
  if (parsedWsUrl.host.toLowerCase() !== parsedHubUrl.host.toLowerCase() || parsedWsUrl.pathname !== expectedWsPath) {
    return make('fail', `Hub WS endpoint host or path does not match Hub HTTP origin '${parsedHubUrl.origin}' (expected '/ws/runner').`);
  }
  try {
    const res = await fetchImpl(`${sanitizedHubHttpUrl}/health`, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(HUB_HEALTH_TIMEOUT_MS) });
    if (!res.ok) return make('fail', `Hub /health returned HTTP ${res.status} at ${parsedHubUrl.origin}.`);
    const rawText = await readBoundedText(res, MAX_HEALTH_BODY_BYTES);
    let body: Record<string, unknown> | null = null;
    try { const parsed = JSON.parse(rawText) as unknown; if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>; } catch { body = null; }
    if (!body) return make('fail', `Hub /health returned invalid JSON at ${parsedHubUrl.origin}.`);
    if (body.ok !== true || body.service !== 'councilit-hub') return make('fail', `Unexpected Hub /health payload at ${parsedHubUrl.origin} (expected ok=true, service='councilit-hub').`);
    const statusLabel = typeof body.status === 'string' && body.status.trim() ? body.status.trim() : 'ok';
    const schemaVersion = typeof body.schemaVersion === 'string' && body.schemaVersion.trim() ? body.schemaVersion.trim() : typeof body.schemaVersion === 'number' ? String(body.schemaVersion) : 'unknown';
    const hubVersion = res.headers.get('x-council-it-version')?.trim() || (typeof body.hubVersion === 'string' && body.hubVersion.trim() ? body.hubVersion.trim() : null);
    if (!hubVersion || runnerVersion === 'unknown') {
      return make('warn', `Hub reachable at ${parsedHubUrl.origin} (status=${statusLabel}, schema=${schemaVersion}), but version parity could not be verified (Hub=${hubVersion ?? 'unreported'}, runner=${runnerVersion}).`, 'Upgrade Hub so /health reports hubVersion / X-Council-It-Version.');
    }
    if (normVer(hubVersion) !== normVer(runnerVersion)) {
      return make('warn', `Hub reachable (status=${statusLabel}, schema=${schemaVersion}), version drift: Hub v${hubVersion} vs runner v${runnerVersion}.`, 'Update runner or Hub so versions match.');
    }
    return make('pass', `Hub reachable at ${parsedHubUrl.origin} (status=${statusLabel}, schema=${schemaVersion}, version=${hubVersion}).`);
  } catch (err) {
    return make('fail', `Hub unreachable at ${parsedHubUrl.origin} (${err instanceof Error ? err.message : 'network error'}).`);
  }
}

function checkWorkspaceIsolation(
  workspaceId: string, workspaceValid: boolean, availableClis: string[], ollamaOk: boolean,
  env: NodeJS.ProcessEnv, readText: (p: string) => string | null, dirReadable: (p: string) => boolean,
): RunnerDoctorCheck {
  const mk = (status: RunnerDoctorStatus, summary: string, detail?: string): RunnerDoctorCheck =>
    ({ id: 'workspace_isolation', label: 'Workspace isolation', status, summary, ...(detail ? { detail } : {}) });
  if (!workspaceValid) return mk('fail', 'Invalid workspace ID (must be 1-32 lowercase letters/digits with optional single interior underscores).');

  const isPersonal = workspaceId === 'personal', wsSeg = toWorkspaceEnvSegment(workspaceId);
  const otherHomes = new Set<string>(), otherGemini = new Set<string>(), otherCodexDirs = new Set<string>(), otherClaude = new Set<string>();
  const otherAuthPaths = new Set<string>(), otherAuthFps = new Set<string>();
  const addCliHome = (dir?: string) => {
    const p = normPath(dir);
    if (!p) return;
    otherHomes.add(p);
    const g = normPath(join(p, '.gemini'));
    if (g) otherGemini.add(g);
  };
  const addCodexDir = (dir?: string) => {
    const p = normPath(dir);
    if (!p) return;
    otherCodexDirs.add(p);
    const authP = normPath(join(p, 'auth.json'));
    if (authP) otherAuthPaths.add(authP);
    const raw = readText(join(p, 'auth.json')) ?? (authP ? readText(authP) : null);
    if (raw) for (const fp of codexAuthFingerprints(raw)) otherAuthFps.add(fp);
  };
  const otherWsSegs = new Set<string>();
  for (const [k, v] of Object.entries(env)) {
    if (!v?.trim()) continue;
    if (k.startsWith('COUNCIL_CLI_HOME_') && k !== `COUNCIL_CLI_HOME_${wsSeg}`) {
      addCliHome(v);
      otherWsSegs.add(k.slice('COUNCIL_CLI_HOME_'.length));
    } else if (k.startsWith('CODEX_HOME_') && k !== `CODEX_HOME_${wsSeg}`) {
      otherWsSegs.add(k.slice('CODEX_HOME_'.length));
    } else if (k.startsWith('CLAUDE_CODE_OAUTH_TOKEN_') && k !== `CLAUDE_CODE_OAUTH_TOKEN_${wsSeg}`) {
      otherClaude.add(v.trim());
    }
  }
  if (!isPersonal) {
    if (!env.COUNCIL_CLI_HOME_PERSONAL?.trim()) addCliHome(env.HOME);
    addCodexDir(resolveCodexSourceHome('personal', env));
    if (!env.CLAUDE_CODE_OAUTH_TOKEN_PERSONAL?.trim() && env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) otherClaude.add(env.CLAUDE_CODE_OAUTH_TOKEN.trim());
  }
  for (const seg of otherWsSegs) {
    if (seg === 'PERSONAL' && !isPersonal) continue;
    const cliHome = env[`COUNCIL_CLI_HOME_${seg}`]?.trim();
    addCodexDir(env[`CODEX_HOME_${seg}`]?.trim() || (cliHome ? join(cliHome, '.codex') : undefined));
  }

  const wsCliHomeRaw = env[`COUNCIL_CLI_HOME_${wsSeg}`]?.trim() || (isPersonal ? env.HOME?.trim() : undefined);
  const wsCliHome = normPath(wsCliHomeRaw);
  const wsGemini = wsCliHomeRaw ? normPath(join(wsCliHomeRaw, '.gemini')) : null;
  const wsCodexHomeRaw = resolveCodexSourceHome(workspaceId, env);
  const wsCodexHome = normPath(wsCodexHomeRaw);
  const wsClaude = env[`CLAUDE_CODE_OAUTH_TOKEN_${wsSeg}`]?.trim() || (isPersonal ? env.CLAUDE_CODE_OAUTH_TOKEN?.trim() : '') || '';

  let codexOk = true, codexReason: string | undefined, codexShared = false;
  if (availableClis.includes('codex')) {
    if (!wsCodexHomeRaw) {
      codexOk = false; codexReason = isPersonal ? 'HOME is unset (cannot locate ~/.codex/auth.json)' : `set CODEX_HOME_${wsSeg} or COUNCIL_CLI_HOME_${wsSeg}`;
    } else {
      const authPath = join(wsCodexHomeRaw, 'auth.json'), canonAuth = normPath(authPath);
      const raw = readText(authPath) ?? (canonAuth ? readText(canonAuth) : null);
      if (raw === null) { codexOk = false; codexReason = `Codex auth.json not found or unreadable at ${authPath}`; }
      else if (!isCodexSubscriptionAuthJson(raw)) { codexOk = false; codexReason = `Codex auth.json at ${authPath} uses API-key mode or lacks subscription OAuth tokens`; }
      else if ((wsCodexHome && otherCodexDirs.has(wsCodexHome)) || (canonAuth && otherAuthPaths.has(canonAuth)) || codexAuthFingerprints(raw).some((fp) => otherAuthFps.has(fp))) {
        codexShared = true;
      }
    }
  }

  const agyDirOk = !wsCliHomeRaw || dirReadable(wsCliHomeRaw);
  const sharedByCli: Record<string, boolean> = {
    claude: Boolean(wsClaude && otherClaude.has(wsClaude)),
    codex: codexShared,
    agy: Boolean((wsCliHome && otherHomes.has(wsCliHome)) || (wsGemini && otherGemini.has(wsGemini))),
  };
  const configuredByCli: Record<string, boolean> = {
    claude: isPersonal || Boolean(wsClaude),
    codex: codexOk,
    agy: (isPersonal ? agyDirOk : Boolean(wsCliHome) && agyDirOk),
  };
  const neededByCli: Record<string, string> = {
    claude: sharedByCli.claude ? `CLAUDE_CODE_OAUTH_TOKEN_${wsSeg} must not be shared with another workspace` : `CLAUDE_CODE_OAUTH_TOKEN_${wsSeg}`,
    codex: sharedByCli.codex ? `Codex credentials for '${workspaceId}' must not be shared with another workspace` : (codexReason ?? `CODEX_HOME_${wsSeg} or COUNCIL_CLI_HOME_${wsSeg}`),
    agy: sharedByCli.agy ? `COUNCIL_CLI_HOME_${wsSeg} must not be shared with another workspace` : !agyDirOk ? `CLI home directory for '${workspaceId}' does not exist or is unreadable` : `COUNCIL_CLI_HOME_${wsSeg}`,
  };
  const covered = availableClis.filter((cli) => configuredByCli[cli] && !sharedByCli[cli]);
  const shared = availableClis.filter((cli) => sharedByCli[cli]);
  const missing = availableClis.filter((cli) => !configuredByCli[cli] && !sharedByCli[cli]);
  if (availableClis.length === 0) {
    return mk(isPersonal || ollamaOk ? 'pass' : 'warn',
      isPersonal ? "Personal workspace ('personal') uses standard local CLI credentials." : ollamaOk ? `Workspace '${workspaceId}' has no subscription CLIs in PATH (Ollama-only).` : `Workspace '${workspaceId}' has no workspace-scoped CLI env vars set (CLI turns fail closed).`,
      isPersonal || ollamaOk ? undefined : `Configure CLAUDE_CODE_OAUTH_TOKEN_${wsSeg}, CODEX_HOME_${wsSeg}, and/or COUNCIL_CLI_HOME_${wsSeg}.`);
  }
  if (shared.length === 0 && missing.length === 0) {
    return mk('pass', isPersonal ? "Personal workspace ('personal') uses standard local CLI credentials." : `Workspace '${workspaceId}' has isolated CLI config for all available CLIs (${covered.join(', ')}).`);
  }
  const issues = [missing.length ? `missing usable credentials for ${missing.join(', ')} (fail closed)` : '', shared.length ? `credentials shared with another workspace for ${shared.join(', ')}` : ''].filter(Boolean).join('; ');
  return mk('warn', `Workspace '${workspaceId}' isolation issue: ${issues}${covered.length > 0 ? ` (isolated: ${covered.join(', ')})` : ''}.`, [...new Set([...missing, ...shared].map((cli) => neededByCli[cli]))].join('; '));
}

function formatHumanReport(report: RunnerDoctorReport): string {
  const lines = [`[councilit-runner] doctor v${report.runnerVersion} (workspace=${report.workspaceId}, hub=${report.hubHttpUrl})`];
  for (const c of report.checks) { lines.push(`  [${c.status.toUpperCase().padEnd(4)}] ${c.label}: ${c.summary}`); if (c.detail) lines.push(`         ${c.detail}`); }
  const count = (s: RunnerDoctorStatus) => report.checks.filter((c) => c.status === s).length;
  lines.push(`Result: ${report.ok ? 'OK' : 'FAILED'} (${count('pass')} pass, ${count('warn')} warn, ${count('fail')} fail)`);
  return lines.join('\n');
}

export async function runRunnerDoctor(argv: string[] = [], deps?: RunnerDoctorDeps): Promise<RunnerDoctorReport> {
  const args = parseDoctorArgs(argv);
  const baseEnv = deps?.env ?? process.env;
  const env: NodeJS.ProcessEnv = args.workspace ? { ...baseEnv, COUNCIL_RUNNER_WORKSPACE: args.workspace } : baseEnv;
  const nodeVersion = normVer(deps?.nodeVersion ?? process.versions.node);
  const runnerVersion = deps?.runnerVersion ?? readRunnerPackageVersion();
  const isExec = deps?.isExecutable ?? isExecutableInPath;
  const readText = deps?.readTextFile ?? defaultReadTextFile;
  const dirReadable = deps?.dirReadable ?? defaultDirReadable;
  const checks: RunnerDoctorCheck[] = [];
  const add = (id: string, label: string, status: RunnerDoctorStatus, summary: string, detail?: string) =>
    checks.push({ id, label, status, summary, ...(detail ? { detail } : {}) });

  // 1. Node.js runtime (>= 22.0.0)
  const nodeMajor = Number(nodeVersion.split('.')[0]);
  add('node_runtime', 'Node.js runtime', Number.isFinite(nodeMajor) && nodeMajor >= 22 ? 'pass' : 'fail',
    Number.isFinite(nodeMajor) && nodeMajor >= 22 ? `Node.js v${nodeVersion} (>= 22.0.0).` : `Node.js v${nodeVersion} is unsupported (requires >= 22.0.0).`);

  // 2. Runner config & credentials (matches index.ts via resolveRunnerRuntimeConfig)
  const requestedWorkspace = (env.COUNCIL_RUNNER_WORKSPACE ?? '').trim().toLowerCase();
  const configPath = getRunnerConfigPath(requestedWorkspace || undefined, deps?.configPath, env);
  const configExists = (deps?.fileExists ?? existsSync)(configPath);
  const pairedConfig = configExists ? (deps?.loadPairedConfig ?? loadPairedRunnerConfig)(configPath) : null;
  const fileMode = configExists && (deps?.platform ?? process.platform) !== 'win32' ? (deps?.statMode ?? defaultStatMode)(configPath) : null;
  const insecureMode = fileMode !== null && (fileMode & 0o077) !== 0;
  const envSecretDefined = env.COUNCIL_RUNNER_SECRET !== undefined;
  const hasEnvSecret = Boolean(env.COUNCIL_RUNNER_SECRET?.trim());
  const runtime = resolveRunnerRuntimeConfig(env, pairedConfig);
  const workspaceId = runtime.workspaceId, workspaceValid = WORKSPACE_ID_PATTERN.test(workspaceId);

  let parsedHubUrl: URL | null = null;
  try { parsedHubUrl = new URL(runtime.hubHttpUrl); } catch { parsedHubUrl = null; }
  const sanitizedHubHttpUrl = parsedHubUrl ? `${parsedHubUrl.origin}${parsedHubUrl.pathname.replace(/\/+$/, '')}` : '<invalid-url>';
  const displayHubUrl = parsedHubUrl ? parsedHubUrl.origin : '<invalid-url>';
  const pairedWsOrigin = safeUrlOrigin(pairedConfig?.hubWsUrl);
  const octalMode = fileMode !== null ? `0${fileMode.toString(8).padStart(3, '0')}` : null;
  const modeHint = insecureMode && octalMode ? ` Also fix insecure file mode (${octalMode}) with chmod 600.` : '';
  const wsMismatch = Boolean(!envSecretDefined && pairedConfig && requestedWorkspace && pairedConfig.workspaceId.trim().toLowerCase() !== requestedWorkspace);
  const originMismatch = Boolean(!envSecretDefined && pairedConfig && !runtime.pairedConfig);

  if (envSecretDefined && !hasEnvSecret) {
    add('credentials', 'Runner credentials', 'fail', 'COUNCIL_RUNNER_SECRET is set in environment but empty/whitespace (runner will send an empty Bearer token).', 'Unset COUNCIL_RUNNER_SECRET to use paired config, or set it to a non-empty secret.');
  } else if (!hasEnvSecret && !pairedConfig) {
    add('credentials', 'Runner credentials', 'fail', configExists ? `Paired config at ${configPath} is invalid or unreadable, and COUNCIL_RUNNER_SECRET is unset.` : `No runner credentials found (COUNCIL_RUNNER_SECRET unset and ${configPath} not found).`, `Run 'councilit-runner pair <6-digit-code> --hub <url>' or set COUNCIL_RUNNER_SECRET.${modeHint}`);
  } else if (wsMismatch || originMismatch) {
    add('credentials', 'Runner credentials', 'fail', `Paired config (workspace=${pairedConfig!.workspaceId}, hubWsOrigin=${pairedWsOrigin ?? 'invalid'}) will be discarded/rejected for target ${wsMismatch ? `workspace=${requestedWorkspace}` : `hub=${safeUrlOrigin(env.COUNCIL_HUB_HTTP_URL) ?? safeUrlOrigin(env.COUNCIL_HUB_WS_URL) ?? '<invalid-url>'}`}.`, `Unset conflicting COUNCIL_HUB_* overrides or re-pair for this target.${modeHint}`);
  } else if (insecureMode && octalMode) {
    add('credentials', 'Runner credentials', 'warn', `Paired config ${configPath} has insecure permissions (${octalMode}; expected 0600).`, `workspace=${pairedConfig?.workspaceId ?? workspaceId}, hubWsOrigin=${pairedWsOrigin ?? 'n/a'}. Run: chmod 600 ${configPath}`);
  } else if (!hasEnvSecret && pairedConfig) {
    add('credentials', 'Runner credentials', 'pass', `Paired config loaded (workspace=${pairedConfig.workspaceId}, hubWsOrigin=${pairedWsOrigin ?? 'invalid'}).`, `config=${configPath}${octalMode ? ` (mode ${octalMode})` : ''}, tokenId=${pairedConfig.tokenId}`);
  } else {
    const devRemote = env.COUNCIL_RUNNER_SECRET?.trim() === 'dev-runner-secret' && parsedHubUrl !== null && !isLoopbackHost(parsedHubUrl.hostname);
    add('credentials', 'Runner credentials', devRemote ? 'warn' : 'pass', devRemote ? `COUNCIL_RUNNER_SECRET uses default dev secret against non-loopback Hub (workspace=${workspaceId}).` : `COUNCIL_RUNNER_SECRET configured via environment (workspace=${workspaceId}).`);
  }

  // 3. Hub WS validation + HTTP reachability & version drift + live runner WS auth probe
  const hubCheck = await checkHubHealth(runtime.hubHttpUrl, parsedHubUrl, sanitizedHubHttpUrl, runtime.hubWsUrl, runnerVersion, deps?.fetchImpl ?? fetch);
  checks.push(hubCheck);
  const credsCheck = checks.find((c) => c.id === 'credentials')!;
  if (credsCheck.status !== 'fail' && hubCheck.status !== 'fail' && workspaceValid) {
    const authProbe = await (deps?.probeWsAuth ?? defaultProbeRunnerWsAuth)(runtime.hubWsUrl, runtime.runnerSecret, workspaceId);
    add('hub_auth', 'Hub runner auth', authProbe.ok ? 'pass' : 'fail',
      authProbe.ok ? `Hub accepted runner credentials for workspace '${workspaceId}'.` : (authProbe.reason ?? `Hub runner auth probe failed for workspace '${workspaceId}'.`));
  }

  // 4 & 5. Loopback Ollama validation + local CLI & Ollama probe
  const rawOllamaHost = env.COUNCIL_OLLAMA_HOST !== undefined ? env.COUNCIL_OLLAMA_HOST.trim() : 'http://127.0.0.1:11434';
  let ollamaOrigin: string | null = null, ollamaHostError: string | null = null;
  try { ollamaOrigin = validateLoopbackOllamaHost(rawOllamaHost); } catch (err) {
    let parses = false; try { new URL(rawOllamaHost); parses = true; } catch { parses = false; }
    ollamaHostError = parses && err instanceof Error ? err.message : 'Invalid COUNCIL_OLLAMA_HOST URL format.';
  }
  let probed: { claude: boolean; agy: boolean; codex: boolean; ollama: boolean; ollamaModels: string[] } | null = null, probeError: string | null = null;
  if (ollamaOrigin) {
    try { probed = await (deps?.probeCapabilities ?? probeLocalCapabilities)({ pathEnv: env.PATH ?? '', ollamaHost: ollamaOrigin, ...(deps?.fetchOllamaTags ? { fetchTagsImpl: deps.fetchOllamaTags } : {}) }); }
    catch (err) { probeError = err instanceof Error ? err.message : 'probe failed'; }
  }
  const useExec = Boolean(deps?.isExecutable) || probed === null;
  const clis: Array<[string, boolean]> = (['claude', 'agy', 'codex'] as const).map((n) => [n, useExec ? isExec(n, env.PATH ?? '') : probed![n]]);
  const availableClis = clis.filter(([, ok]) => ok).map(([n]) => n), missingClis = clis.filter(([, ok]) => !ok).map(([n]) => n);
  const ollamaOk = probed?.ollama ?? false, ollamaModels = probed?.ollamaModels ?? [];

  if (availableClis.length > 0) add('local_clis', 'Local CLI binaries', 'pass', `Available: ${availableClis.join(', ')}${missingClis.length > 0 ? ` (missing: ${missingClis.join(', ')})` : ''}.`);
  else if (ollamaOk) add('local_clis', 'Local CLI binaries', 'pass', 'No subscription CLIs in PATH (claude, agy, codex); local Ollama runtime is available.');
  else add('local_clis', 'Local CLI binaries', 'warn', 'No local CLI binaries (claude, agy, codex) or reachable Ollama runtime found.', 'Install claude, agy, or codex on PATH or start local Ollama on 127.0.0.1:11434.');

  if (ollamaHostError || probeError) add('ollama', 'Loopback Ollama', 'fail', ollamaHostError ?? `Ollama probe error: ${probeError}`);
  else if (ollamaOk) {
    const families = [...new Set(ollamaModels.map((m) => m.split(':')[0]!).filter(Boolean))];
    const countLabel = ollamaModels.length >= 30 ? '30+ local models' : `${ollamaModels.length} local model${ollamaModels.length === 1 ? '' : 's'}`;
    add('ollama', 'Loopback Ollama', ollamaModels.length > 0 ? 'pass' : 'warn',
      ollamaModels.length > 0 ? `Reachable at ${ollamaOrigin} (${countLabel}: ${ollamaModels.slice(0, 5).join(', ')}${ollamaModels.length > 5 ? ', ...' : ''}).` : `Reachable at ${ollamaOrigin}, but 0 local models are installed.`,
      families.length > 0 ? `families=${families.slice(0, 8).join(', ')}` : undefined);
  } else add('ollama', 'Loopback Ollama', 'warn', `Loopback host valid (${ollamaOrigin}), but Ollama did not return a valid /api/tags response (daemon stopped or unhealthy; optional if using CLIs).`);

  // 6. Workspace isolation & canonical Codex auth.json check
  checks.push(checkWorkspaceIsolation(workspaceId, workspaceValid, availableClis, ollamaOk, env, readText, dirReadable));

  const ok = checks.every((c) => c.status !== 'fail');
  const report: RunnerDoctorReport = { ok, exitCode: ok ? 0 : 1, runnerVersion, workspaceId: workspaceValid ? workspaceId : '<invalid-workspace>', hubHttpUrl: displayHubUrl, checks };
  (deps?.writeStdout ?? ((line: string) => console.log(line)))(args.json ? JSON.stringify(report, null, 2) : formatHumanReport(report));
  return report;
}
