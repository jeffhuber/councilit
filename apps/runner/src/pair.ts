import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';

export interface PairedRunnerConfig {
  hubWsUrl: string; hubHttpUrl: string; workspaceId: string; runnerToken: string; tokenId: string; label: string; pairedAt: string;
}

export const DEFAULT_RUNNER_CONFIG_DIR = join(homedir(), '.councilit');
const CONFIG_KEYS = ['hubWsUrl', 'hubHttpUrl', 'workspaceId', 'runnerToken', 'tokenId', 'label', 'pairedAt'] as const;

export interface RunnerRuntimeConfig {
  pairedConfig: PairedRunnerConfig | null; hubWsUrl: string; hubHttpUrl: string; runnerSecret: string; workspaceId: string;
}

export const safeUrlOrigin = (raw?: string): string | null => { try { return raw ? new URL(raw).origin : null; } catch { return null; } };
export const toWorkspaceEnvSegment = (value: string): string =>
  value.trim().replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();

export function isCodexSubscriptionAuthJson(raw: string): boolean {
  try {
    const p = JSON.parse(raw) as { auth_mode?: unknown; OPENAI_API_KEY?: unknown; tokens?: unknown };
    if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
    if (typeof p.auth_mode === 'string' && p.auth_mode.toLowerCase().includes('api')) return false;
    if (typeof p.OPENAI_API_KEY === 'string' && p.OPENAI_API_KEY.trim().length > 0) return false;
    if (!p.tokens || typeof p.tokens !== 'object' || Array.isArray(p.tokens)) return false;
    const t = p.tokens as Record<string, unknown>;
    return (typeof t.access_token === 'string' && t.access_token.trim().length > 0) ||
      (typeof t.refresh_token === 'string' && t.refresh_token.trim().length > 0);
  } catch { return false; }
}

export function resolveCodexSourceHome(workspaceId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const wsSeg = toWorkspaceEnvSegment(workspaceId);
  const wsHome = env[`COUNCIL_CLI_HOME_${wsSeg}`];
  return env[`CODEX_HOME_${wsSeg}`] ?? (wsHome ? join(wsHome, '.codex') : workspaceId === 'personal' && env.HOME ? join(env.HOME, '.codex') : undefined);
}

export function resolveRunnerRuntimeConfig(env: NodeJS.ProcessEnv, rawPaired: PairedRunnerConfig | null): RunnerRuntimeConfig {
  const sameOrigin = (a?: string, b?: string): boolean => { const oa = safeUrlOrigin(a); return oa !== null && oa === safeUrlOrigin(b); };
  const pairedForAuth = env.COUNCIL_RUNNER_SECRET === undefined ? rawPaired : null;
  const pairedConfig =
    pairedForAuth &&
    (env.COUNCIL_HUB_WS_URL === undefined || sameOrigin(env.COUNCIL_HUB_WS_URL, pairedForAuth.hubWsUrl)) &&
    (env.COUNCIL_HUB_HTTP_URL === undefined || sameOrigin(env.COUNCIL_HUB_HTTP_URL, pairedForAuth.hubHttpUrl))
      ? pairedForAuth : null;
  const hubWsUrl = env.COUNCIL_HUB_WS_URL ?? pairedConfig?.hubWsUrl ?? 'ws://localhost:8787/ws/runner';
  const hubHttpUrl = env.COUNCIL_HUB_HTTP_URL ?? pairedConfig?.hubHttpUrl ??
    hubWsUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/ws\/runner\/?$/, '');
  const runnerSecret = env.COUNCIL_RUNNER_SECRET ?? pairedConfig?.runnerToken ?? 'dev-runner-secret';
  const workspaceId = (env.COUNCIL_RUNNER_WORKSPACE ?? pairedConfig?.workspaceId ?? 'personal').trim().toLowerCase();
  return { pairedConfig, hubWsUrl, hubHttpUrl, runnerSecret, workspaceId };
}

export function getRunnerConfigPath(workspaceId?: string, configPathOverride?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (configPathOverride?.trim()) return configPathOverride.trim();
  if (env.COUNCIL_RUNNER_CONFIG_FILE?.trim()) return env.COUNCIL_RUNNER_CONFIG_FILE.trim();
  const safeWs = (workspaceId?.trim().toLowerCase() ?? '').replace(/[^a-z0-9_-]+/g, '');
  return join(DEFAULT_RUNNER_CONFIG_DIR, safeWs && safeWs !== 'personal' ? `runner-${safeWs}.json` : 'runner.json');
}

export function savePairedRunnerConfig(config: PairedRunnerConfig, filePath?: string): string {
  const targetPath = filePath ?? getRunnerConfigPath(config.workspaceId);
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, targetPath);
  return targetPath;
}

export function loadPairedRunnerConfig(filePath?: string): PairedRunnerConfig | null {
  const targetPath = filePath ?? getRunnerConfigPath(process.env.COUNCIL_RUNNER_WORKSPACE);
  if (!existsSync(targetPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(targetPath, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!CONFIG_KEYS.every((k) => typeof parsed[k] === 'string' && parsed[k].trim().length > 0)) return null;
    return {
      hubWsUrl: parsed.hubWsUrl as string, hubHttpUrl: parsed.hubHttpUrl as string, workspaceId: parsed.workspaceId as string,
      runnerToken: parsed.runnerToken as string, tokenId: parsed.tokenId as string, label: parsed.label as string, pairedAt: parsed.pairedAt as string,
    };
  } catch { return null; }
}

export async function runPairCommand(
  argv: string[],
  deps?: { fetchImpl?: typeof fetch; promptCode?: () => Promise<string>; configPath?: string },
): Promise<PairedRunnerConfig> {
  let code = '', hubArg = process.env.COUNCIL_HUB_HTTP_URL ?? 'https://mcp.councilit.ai', label = hostname(), configOverride = deps?.configPath;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!, readVal = (flag: string) => (arg === flag ? argv[++i] : arg.slice(flag.length + 1));
    if (arg === '--hub' || arg.startsWith('--hub=')) { hubArg = readVal('--hub') ?? ''; if (!hubArg) throw new Error('--hub requires a URL.'); }
    else if (arg === '--label' || arg.startsWith('--label=')) { label = readVal('--label') ?? ''; if (!label) throw new Error('--label requires a value.'); }
    else if (arg === '--config' || arg.startsWith('--config=')) { configOverride = readVal('--config') ?? ''; if (!configOverride) throw new Error('--config requires a path.'); }
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else if (!code) code = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!code) {
    if (deps?.promptCode) code = await deps.promptCode();
    else { const rl = createInterface({ input: stdin, output: stdout }); try { code = await rl.question('Enter 6-digit pairing code from War Room: '); } finally { rl.close(); } }
  }
  code = code.trim();
  if (!/^\d{6}$/.test(code)) throw new Error('Pairing code must be a 6-digit numeric code.');
  let parsedHub: URL;
  try { parsedHub = new URL(hubArg.trim()); } catch { throw new Error(`Invalid Hub URL: ${hubArg}`); }
  const isLoopback = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  const hubIsLoopback = isLoopback(parsedHub.hostname.toLowerCase());
  if (parsedHub.protocol !== 'https:' && !(parsedHub.protocol === 'http:' && hubIsLoopback)) {
    throw new Error('Refusing plaintext http:// pairing for non-loopback Hub (use https://).');
  }
  const hubHttpUrl = `${parsedHub.origin}${parsedHub.pathname.replace(/\/+$/, '')}`;
  const res = await (deps?.fetchImpl ?? fetch)(`${hubHttpUrl}/api/runner/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, label: label.trim().slice(0, 80) || hostname() }), signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Pairing failed (${typeof body.error === 'string' ? body.error : `HTTP ${res.status}`}).`);
  if (!(['runnerToken', 'tokenId', 'workspaceId', 'wsUrl', 'label'] as const).every((k) => typeof body[k] === 'string' && body[k].trim())) {
    throw new Error('Hub returned malformed pairing response.');
  }
  let parsedWs: URL;
  try { parsedWs = new URL(body.wsUrl as string); } catch { throw new Error('Hub returned invalid WebSocket URL.'); }
  const wsSecureOk = parsedWs.protocol === 'wss:' || (parsedWs.protocol === 'ws:' && parsedHub.protocol === 'http:' && isLoopback(parsedWs.hostname.toLowerCase()));
  if (!wsSecureOk || parsedWs.host.toLowerCase() !== parsedHub.host.toLowerCase()) {
    throw new Error('Hub returned mismatched or insecure WebSocket URL.');
  }
  const config: PairedRunnerConfig = {
    hubWsUrl: body.wsUrl as string, hubHttpUrl, workspaceId: body.workspaceId as string,
    runnerToken: body.runnerToken as string, tokenId: body.tokenId as string, label: body.label as string, pairedAt: new Date().toISOString(),
  };
  const savedPath = savePairedRunnerConfig(config, configOverride);
  console.log(`[councilit-runner] paired '${config.label}' (tokenId=${config.tokenId}, workspace=${config.workspaceId}) -> ${savedPath}`);
  return config;
}
