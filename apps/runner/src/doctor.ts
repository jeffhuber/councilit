import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_ID_PATTERN } from '@councilit/shared';
import { isExecutableInPath, probeLocalCapabilities, validateLoopbackOllamaHost } from './ollama.js';
import { DEFAULT_RUNNER_CONFIG_DIR, getRunnerConfigPath, loadPairedRunnerConfig, type PairedRunnerConfig } from './pair.js';

export type RunnerDoctorStatus = 'pass' | 'warn' | 'fail';

export interface RunnerDoctorCheck {
  id: string; label: string; status: RunnerDoctorStatus; summary: string; detail?: string;
}

export interface RunnerDoctorReport {
  ok: boolean; exitCode: 0 | 1; runnerVersion: string; workspaceId: string; hubHttpUrl: string; checks: RunnerDoctorCheck[];
}

export interface RunnerDoctorDeps {
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  runnerVersion?: string;
  platform?: NodeJS.Platform;
  fetchImpl?: typeof fetch;
  probeCapabilities?: typeof probeLocalCapabilities;
  fetchOllamaTags?: (origin: string, timeoutMs: number) => Promise<{ status: number; body: string }>;
  isExecutable?: (binName: string, pathEnv?: string) => boolean;
  statMode?: (filePath: string) => number | null;
  fileExists?: (filePath: string) => boolean;
  loadPairedConfig?: (filePath?: string) => PairedRunnerConfig | null;
  writeStdout?: (line: string) => void;
  configPath?: string;
}

const HUB_HEALTH_TIMEOUT_MS = 8_000;
const MAX_HEALTH_BODY_BYTES = 64 * 1024;

function readRunnerPackageVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch { /* fallback below */ }
  return '0.5.0';
}

const safeOrigin = (raw?: string): string | null => { try { return raw ? new URL(raw).origin : null; } catch { return null; } };
const isLoopbackHost = (host: string): boolean => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.toLowerCase());
const toEnvSegment = (value: string): string => value.trim().replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
const deriveHubHttpFromWs = (wsUrl: string): string =>
  wsUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/ws\/runner$/, '');

function deriveHubWsFromHttp(httpUrl: string): string {
  try {
    const u = new URL(httpUrl);
    const proto = u.protocol === 'https:' ? 'wss:' : u.protocol === 'http:' ? 'ws:' : '';
    return proto ? `${proto}//${u.host}${u.pathname.replace(/\/+$/, '')}/ws/runner` : '';
  } catch { return ''; }
}

function resolveDoctorConfigPath(workspaceId: string | undefined, env: NodeJS.ProcessEnv, override?: string): string {
  if (override?.trim()) return override.trim();
  if (env.COUNCIL_RUNNER_CONFIG_FILE?.trim()) return env.COUNCIL_RUNNER_CONFIG_FILE.trim();
  if (env === process.env || !process.env.COUNCIL_RUNNER_CONFIG_FILE?.trim()) return getRunnerConfigPath(workspaceId);
  const safeWs = (workspaceId?.trim().toLowerCase() ?? '').replace(/[^a-z0-9_-]+/g, '');
  return join(DEFAULT_RUNNER_CONFIG_DIR, safeWs && safeWs !== 'personal' ? `runner-${safeWs}.json` : 'runner.json');
}

function defaultStatMode(filePath: string): number | null {
  try { const st = statSync(filePath); return st.isFile() ? st.mode & 0o777 : null; } catch { return null; }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) throw new Error(`Hub /health response exceeded ${maxBytes} bytes.`);
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`Hub /health response exceeded ${maxBytes} bytes.`);
    return text;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    const buf = Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error(`Hub /health response exceeded ${maxBytes} bytes.`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function parseDoctorArgs(argv: string[]): { json: boolean; workspace?: string; hub?: string; config?: string } {
  let json = false, workspace: string | undefined, hub: string | undefined, config: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!, readVal = (flag: string) => (arg === flag ? argv[++i] : arg.slice(flag.length + 1));
    if (arg === '--json') json = true;
    else if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const val = readVal('--workspace')?.trim().toLowerCase() ?? '';
      if (!val || !WORKSPACE_ID_PATTERN.test(val)) throw new Error('--workspace requires a valid workspace ID (lowercase letters/digits with optional single interior underscores).');
      workspace = val;
    } else if (arg === '--hub' || arg.startsWith('--hub=')) {
      hub = readVal('--hub')?.trim() ?? '';
      if (!hub) throw new Error('--hub requires a URL.');
    } else if (arg === '--config' || arg.startsWith('--config=')) {
      config = readVal('--config')?.trim() ?? '';
      if (!config) throw new Error('--config requires a file path.');
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return { json, workspace, hub, config };
}

async function checkHubHealth(
  parsedHubUrl: URL | null,
  sanitizedHubHttpUrl: string,
  rawHubWs: string,
  runnerVersion: string,
  fetchImpl: typeof fetch,
): Promise<RunnerDoctorCheck> {
  const make = (status: RunnerDoctorStatus, summary: string, detail?: string): RunnerDoctorCheck =>
    ({ id: 'hub_health', label: 'Hub reachability', status, summary, ...(detail ? { detail } : {}) });
  if (!parsedHubUrl) return make('fail', 'Invalid Hub HTTP URL.');
  if (parsedHubUrl.username || parsedHubUrl.password || parsedHubUrl.search || parsedHubUrl.hash) {
    return make('fail', 'Hub HTTP URL must not contain credentials, query strings, or fragments.');
  }
  if (parsedHubUrl.protocol !== 'https:' && !(parsedHubUrl.protocol === 'http:' && isLoopbackHost(parsedHubUrl.hostname))) {
    return make('fail', `Refusing plaintext http:// Hub URL for non-loopback host '${parsedHubUrl.hostname}' (use https://).`);
  }
  let parsedWsUrl: URL | null = null;
  try { parsedWsUrl = rawHubWs ? new URL(rawHubWs) : null; } catch { parsedWsUrl = null; }
  if (!parsedWsUrl) return make('fail', 'Invalid Hub WebSocket URL (COUNCIL_HUB_WS_URL / paired hubWsUrl).');
  if (parsedWsUrl.username || parsedWsUrl.password || parsedWsUrl.search || parsedWsUrl.hash) {
    return make('fail', 'Hub WebSocket URL must not contain credentials, query strings, or fragments.');
  }
  const wsSecureOk = parsedWsUrl.protocol === 'wss:' ||
    (parsedWsUrl.protocol === 'ws:' && parsedHubUrl.protocol === 'http:' && isLoopbackHost(parsedWsUrl.hostname));
  if (!wsSecureOk) return make('fail', `Refusing insecure or non-WebSocket Hub WS URL '${parsedWsUrl.protocol}//${parsedWsUrl.host}' (use wss:// or loopback ws://).`);
  const expectedWsPath = `${parsedHubUrl.pathname.replace(/\/+$/, '')}/ws/runner`;
  if (parsedWsUrl.host.toLowerCase() !== parsedHubUrl.host.toLowerCase() || parsedWsUrl.pathname !== expectedWsPath) {
    return make('fail', `Invalid Hub WS endpoint '${parsedWsUrl.host}${parsedWsUrl.pathname}' (expected '${parsedHubUrl.host}${expectedWsPath}').`);
  }
  try {
    const res = await fetchImpl(`${sanitizedHubHttpUrl}/health`, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(HUB_HEALTH_TIMEOUT_MS),
    });
    if (!res.ok) return make('fail', `Hub /health returned HTTP ${res.status} at ${parsedHubUrl.origin}.`);
    const rawText = await readBoundedText(res, MAX_HEALTH_BODY_BYTES);
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch { body = null; }
    if (!body) return make('fail', `Hub /health returned invalid JSON at ${parsedHubUrl.origin}.`);
    if (body.ok !== true || body.service !== 'councilit-hub') {
      return make('fail', `Unexpected Hub /health payload at ${parsedHubUrl.origin} (expected ok=true, service='councilit-hub').`);
    }
    const statusLabel = typeof body.status === 'string' && body.status.trim() ? body.status.trim() : 'ok';
    const schemaVersion = typeof body.schemaVersion === 'string' && body.schemaVersion.trim()
      ? body.schemaVersion.trim() : typeof body.schemaVersion === 'number' ? String(body.schemaVersion) : 'unknown';
    const hubVersion = res.headers.get('x-council-it-version')?.trim() ||
      (typeof body.hubVersion === 'string' && body.hubVersion.trim() ? body.hubVersion.trim() : null);

    if (hubVersion && hubVersion !== runnerVersion) {
      return make('warn', `Hub reachable (status=${statusLabel}, schema=${schemaVersion}), version drift: Hub v${hubVersion} vs runner v${runnerVersion}.`, 'Update runner or Hub so versions match.');
    }
    return make('pass', `Hub reachable at ${parsedHubUrl.origin} (status=${statusLabel}, schema=${schemaVersion}, version=${hubVersion ?? 'unreported'}).`);
  } catch (err) {
    return make('fail', `Hub unreachable at ${parsedHubUrl.origin} (${err instanceof Error ? err.message : 'network error'}).`);
  }
}

function formatHumanReport(report: RunnerDoctorReport): string {
  const lines = [`[councilit-runner] doctor v${report.runnerVersion} (workspace=${report.workspaceId}, hub=${report.hubHttpUrl})`];
  for (const check of report.checks) {
    lines.push(`  [${check.status.toUpperCase().padEnd(4)}] ${check.label}: ${check.summary}`);
    if (check.detail) lines.push(`         ${check.detail}`);
  }
  const count = (s: RunnerDoctorStatus) => report.checks.filter((c) => c.status === s).length;
  lines.push(`Result: ${report.ok ? 'OK' : 'FAILED'} (${count('pass')} pass, ${count('warn')} warn, ${count('fail')} fail)`);
  return lines.join('\n');
}

export async function runRunnerDoctor(argv: string[] = [], deps?: RunnerDoctorDeps): Promise<RunnerDoctorReport> {
  const args = parseDoctorArgs(argv);
  const env = deps?.env ?? process.env;
  const nodeVersion = (deps?.nodeVersion ?? process.versions.node).replace(/^v/i, '');
  const runnerVersion = deps?.runnerVersion ?? readRunnerPackageVersion();
  const platform = deps?.platform ?? process.platform;
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const isExec = deps?.isExecutable ?? isExecutableInPath;
  const fileExists = deps?.fileExists ?? existsSync;
  const statMode = deps?.statMode ?? defaultStatMode;
  const loadPaired = deps?.loadPairedConfig ?? loadPairedRunnerConfig;
  const writeStdout = deps?.writeStdout ?? ((line: string) => console.log(line));

  const checks: RunnerDoctorCheck[] = [];
  const add = (id: string, label: string, status: RunnerDoctorStatus, summary: string, detail?: string) =>
    checks.push({ id, label, status, summary, ...(detail ? { detail } : {}) });

  // 1. Node.js runtime (>= 22.0.0)
  const nodeMajor = Number(nodeVersion.split('.')[0]);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 22;
  add('node_runtime', 'Node.js runtime', nodeOk ? 'pass' : 'fail',
    nodeOk ? `Node.js v${nodeVersion} (>= 22.0.0).` : `Node.js v${nodeVersion} is unsupported (requires >= 22.0.0).`);

  // 2. Runner config & credentials
  const requestedWorkspace = (args.workspace ?? env.COUNCIL_RUNNER_WORKSPACE ?? '').trim().toLowerCase();
  const configPath = resolveDoctorConfigPath(requestedWorkspace || undefined, env, args.config ?? deps?.configPath);
  const configExists = fileExists(configPath);
  const pairedConfig = configExists ? loadPaired(configPath) : null;
  const fileMode = configExists && platform !== 'win32' ? statMode(configPath) : null;
  const insecureMode = fileMode !== null && (fileMode & 0o077) !== 0;
  const envSecretDefined = env.COUNCIL_RUNNER_SECRET !== undefined;
  const hasEnvSecret = Boolean(env.COUNCIL_RUNNER_SECRET?.trim());
  const activePaired = envSecretDefined ? null : pairedConfig;
  const rawWorkspace = args.workspace ?? (env.COUNCIL_RUNNER_WORKSPACE !== undefined ? env.COUNCIL_RUNNER_WORKSPACE : activePaired?.workspaceId ?? 'personal');
  const workspaceId = rawWorkspace.trim().toLowerCase();
  const workspaceValid = WORKSPACE_ID_PATTERN.test(workspaceId);

  const rawHubWs =
    env.COUNCIL_HUB_WS_URL !== undefined ? env.COUNCIL_HUB_WS_URL.trim()
      : activePaired?.hubWsUrl ?? (args.hub ? deriveHubWsFromHttp(args.hub) : 'ws://localhost:8787/ws/runner');
  const rawHubHttp =
    args.hub || (env.COUNCIL_HUB_HTTP_URL !== undefined ? env.COUNCIL_HUB_HTTP_URL.trim()
      : env.COUNCIL_HUB_WS_URL !== undefined ? (env.COUNCIL_HUB_WS_URL.trim() ? deriveHubHttpFromWs(env.COUNCIL_HUB_WS_URL.trim()) : '')
        : activePaired?.hubHttpUrl || (activePaired?.hubWsUrl ? deriveHubHttpFromWs(activePaired.hubWsUrl) : '') || 'http://localhost:8787');

  let parsedHubUrl: URL | null = null;
  try { parsedHubUrl = new URL(rawHubHttp); } catch { parsedHubUrl = null; }
  const sanitizedHubHttpUrl = parsedHubUrl ? `${parsedHubUrl.origin}${parsedHubUrl.pathname.replace(/\/+$/, '')}` : '<invalid-url>';
  const pairedWsOrigin = safeOrigin(pairedConfig?.hubWsUrl);
  const pairedHttpOrigin = safeOrigin(pairedConfig?.hubHttpUrl);
  const envWsOrigin = safeOrigin(env.COUNCIL_HUB_WS_URL?.trim());
  const envHttpOrigin = safeOrigin(env.COUNCIL_HUB_HTTP_URL?.trim());
  const hubArgOrigin = safeOrigin(args.hub);
  const octalMode = fileMode !== null ? `0${fileMode.toString(8).padStart(3, '0')}` : null;
  const wsMismatch = Boolean(!envSecretDefined && pairedConfig && requestedWorkspace && pairedConfig.workspaceId.trim().toLowerCase() !== requestedWorkspace);
  const originMismatch = Boolean(!envSecretDefined && pairedConfig && (
    (env.COUNCIL_HUB_WS_URL !== undefined && (!envWsOrigin || envWsOrigin !== pairedWsOrigin)) ||
    (env.COUNCIL_HUB_HTTP_URL !== undefined && (!envHttpOrigin || envHttpOrigin !== pairedHttpOrigin)) ||
    (args.hub && (!hubArgOrigin || hubArgOrigin !== pairedHttpOrigin))
  ));

  if (envSecretDefined && !hasEnvSecret) {
    add('credentials', 'Runner credentials', 'fail',
      'COUNCIL_RUNNER_SECRET is set in environment but empty/whitespace (runner will send an empty Bearer token).',
      'Unset COUNCIL_RUNNER_SECRET to use paired config, or set it to a non-empty secret.');
  } else if (!hasEnvSecret && !pairedConfig) {
    add('credentials', 'Runner credentials', 'fail',
      configExists ? `Paired config at ${configPath} is invalid or unreadable, and COUNCIL_RUNNER_SECRET is unset.` : `No runner credentials found (COUNCIL_RUNNER_SECRET unset and ${configPath} not found).`,
      `Run 'councilit-runner pair <6-digit-code> --hub <url>' or set COUNCIL_RUNNER_SECRET.${insecureMode && octalMode ? ` Also fix insecure file mode (${octalMode}) with chmod 600.` : ''}`);
  } else if (wsMismatch || originMismatch) {
    add('credentials', 'Runner credentials', 'fail',
      `Paired config (workspace=${pairedConfig!.workspaceId}, hubWsOrigin=${pairedWsOrigin ?? 'invalid'}) will be discarded/rejected for target ${wsMismatch ? `workspace=${requestedWorkspace}` : `hub=${hubArgOrigin ?? envHttpOrigin ?? envWsOrigin ?? '<invalid-url>'}`}.`,
      `Unset conflicting COUNCIL_HUB_* overrides or re-pair for this target.${insecureMode && octalMode ? ` Also fix insecure file mode (${octalMode}) with chmod 600.` : ''}`);
  } else if (insecureMode && octalMode) {
    add('credentials', 'Runner credentials', 'warn',
      `Paired config ${configPath} has insecure permissions (${octalMode}; expected 0600).`,
      `workspace=${pairedConfig?.workspaceId ?? workspaceId}, hubWsOrigin=${pairedWsOrigin ?? 'n/a'}. Run: chmod 600 ${configPath}`);
  } else if (!hasEnvSecret && pairedConfig) {
    add('credentials', 'Runner credentials', 'pass',
      `Paired config loaded (workspace=${pairedConfig.workspaceId}, hubWsOrigin=${pairedWsOrigin ?? 'invalid'}).`,
      `config=${configPath}${octalMode ? ` (mode ${octalMode})` : ''}, tokenId=${pairedConfig.tokenId}`);
  } else {
    const isDevDefaultRemote = env.COUNCIL_RUNNER_SECRET?.trim() === 'dev-runner-secret' && parsedHubUrl !== null && !isLoopbackHost(parsedHubUrl.hostname);
    add('credentials', 'Runner credentials', isDevDefaultRemote ? 'warn' : 'pass',
      isDevDefaultRemote ? `COUNCIL_RUNNER_SECRET uses default dev secret against non-loopback Hub (workspace=${workspaceId}).` : `COUNCIL_RUNNER_SECRET configured via environment (workspace=${workspaceId}).`);
  }

  // 3. Hub WS validation + HTTP reachability & version drift
  checks.push(await checkHubHealth(parsedHubUrl, sanitizedHubHttpUrl, rawHubWs, runnerVersion, fetchImpl));

  // 4 & 5. Loopback Ollama validation + local CLI & Ollama probe
  const rawOllamaHost = env.COUNCIL_OLLAMA_HOST !== undefined ? env.COUNCIL_OLLAMA_HOST.trim() : 'http://127.0.0.1:11434';
  let ollamaOrigin: string | null = null;
  let ollamaHostError: string | null = null;
  try {
    ollamaOrigin = validateLoopbackOllamaHost(rawOllamaHost);
  } catch (err) {
    let parsesAsUrl = false;
    try { new URL(rawOllamaHost); parsesAsUrl = true; } catch { parsesAsUrl = false; }
    ollamaHostError = parsesAsUrl && err instanceof Error ? err.message : 'Invalid COUNCIL_OLLAMA_HOST URL format.';
  }

  let probed: { claude: boolean; agy: boolean; codex: boolean; ollama: boolean; ollamaModels: string[] } | null = null;
  let probeError: string | null = null;
  if (ollamaOrigin) {
    try {
      probed = await (deps?.probeCapabilities ?? probeLocalCapabilities)({
        pathEnv: env.PATH ?? '', ollamaHost: ollamaOrigin,
        ...(deps?.fetchOllamaTags ? { fetchTagsImpl: deps.fetchOllamaTags } : {}),
      });
    } catch (err) {
      probeError = err instanceof Error ? err.message : 'probe failed';
    }
  }

  const useExplicitExec = Boolean(deps?.isExecutable) || probed === null;
  const clis: Array<[string, boolean]> = [
    ['claude', useExplicitExec ? isExec('claude', env.PATH ?? '') : probed!.claude],
    ['agy', useExplicitExec ? isExec('agy', env.PATH ?? '') : probed!.agy],
    ['codex', useExplicitExec ? isExec('codex', env.PATH ?? '') : probed!.codex],
  ];
  const availableClis = clis.filter(([, ok]) => ok).map(([name]) => name);
  const missingClis = clis.filter(([, ok]) => !ok).map(([name]) => name);
  const ollamaOk = probed?.ollama ?? false;
  const ollamaModels = probed?.ollamaModels ?? [];

  if (availableClis.length > 0) {
    add('local_clis', 'Local CLI binaries', 'pass', `Available: ${availableClis.join(', ')}${missingClis.length > 0 ? ` (missing: ${missingClis.join(', ')})` : ''}.`);
  } else if (ollamaOk) {
    add('local_clis', 'Local CLI binaries', 'pass', 'No subscription CLIs in PATH (claude, agy, codex); local Ollama runtime is available.');
  } else {
    add('local_clis', 'Local CLI binaries', 'warn', 'No local CLI binaries (claude, agy, codex) or reachable Ollama runtime found.', 'Install claude, agy, or codex on PATH or start local Ollama on 127.0.0.1:11434.');
  }

  if (ollamaHostError || probeError) {
    add('ollama', 'Loopback Ollama', 'fail', ollamaHostError ?? `Ollama probe error: ${probeError}`);
  } else if (ollamaOk) {
    const families = [...new Set(ollamaModels.map((m) => m.split(':')[0]!).filter(Boolean))];
    add('ollama', 'Loopback Ollama', ollamaModels.length > 0 ? 'pass' : 'warn',
      ollamaModels.length > 0
        ? `Reachable at ${ollamaOrigin} (${ollamaModels.length} local model${ollamaModels.length === 1 ? '' : 's'}: ${ollamaModels.slice(0, 5).join(', ')}${ollamaModels.length > 5 ? ', ...' : ''}).`
        : `Reachable at ${ollamaOrigin}, but 0 local models are installed.`,
      families.length > 0 ? `families=${families.slice(0, 8).join(', ')}` : undefined);
  } else {
    add('ollama', 'Loopback Ollama', 'warn',
      `Loopback host valid (${ollamaOrigin}), but Ollama did not return a valid /api/tags response (daemon stopped or unhealthy; optional if using CLIs).`);
  }

  // 6. Non-personal workspace isolation check (matches WorkspaceIdSchema & buildChildEnv fail-closed rules)
  if (!workspaceValid) {
    add('workspace_isolation', 'Workspace isolation', 'fail',
      'Invalid workspace ID (must be 1-32 lowercase letters/digits with optional single interior underscores).');
  } else if (workspaceId === 'personal') {
    add('workspace_isolation', 'Workspace isolation', 'pass', "Personal workspace ('personal') uses standard local CLI credentials.");
  } else {
    const wsSeg = toEnvSegment(workspaceId);
    const hasCliHomeIso = Boolean(env[`COUNCIL_CLI_HOME_${wsSeg}`]?.trim());
    const coveredByCli: Record<string, boolean> = {
      claude: Boolean(env[`CLAUDE_CODE_OAUTH_TOKEN_${wsSeg}`]?.trim()),
      codex: Boolean(env[`CODEX_HOME_${wsSeg}`]?.trim() || hasCliHomeIso),
      agy: hasCliHomeIso,
    };
    const neededByCli: Record<string, string> = {
      claude: `CLAUDE_CODE_OAUTH_TOKEN_${wsSeg}`, codex: `CODEX_HOME_${wsSeg} or COUNCIL_CLI_HOME_${wsSeg}`, agy: `COUNCIL_CLI_HOME_${wsSeg}`,
    };
    const covered = availableClis.filter((cli) => coveredByCli[cli]);
    const uncovered = availableClis.filter((cli) => !coveredByCli[cli]);
    if (availableClis.length === 0) {
      add('workspace_isolation', 'Workspace isolation', ollamaOk ? 'pass' : 'warn',
        ollamaOk ? `Workspace '${workspaceId}' has no subscription CLIs in PATH (Ollama-only).` : `Workspace '${workspaceId}' has no workspace-scoped CLI env vars set (CLI turns fail closed).`,
        ollamaOk ? undefined : `Configure CLAUDE_CODE_OAUTH_TOKEN_${wsSeg}, CODEX_HOME_${wsSeg}, and/or COUNCIL_CLI_HOME_${wsSeg}.`);
    } else if (uncovered.length === 0) {
      add('workspace_isolation', 'Workspace isolation', 'pass', `Workspace '${workspaceId}' has isolated CLI config for all available CLIs (${covered.join(', ')}).`);
    } else {
      add('workspace_isolation', 'Workspace isolation', 'warn',
        `Workspace '${workspaceId}' is missing isolated CLI config for ${uncovered.join(', ')}${covered.length > 0 ? ` (configured: ${covered.join(', ')})` : ''} (those CLI turns fail closed).`,
        `Set ${[...new Set(uncovered.map((cli) => neededByCli[cli]))].join('; ')}.`);
    }
  }

  const ok = checks.every((c) => c.status !== 'fail');
  const report: RunnerDoctorReport = { ok, exitCode: ok ? 0 : 1, runnerVersion, workspaceId: workspaceValid ? workspaceId : '<invalid-workspace>', hubHttpUrl: sanitizedHubHttpUrl, checks };
  writeStdout(args.json ? JSON.stringify(report, null, 2) : formatHumanReport(report));
  return report;
}
