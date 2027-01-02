import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SAFE_MODEL_SLUG_RE } from './ollama.js';
import {
  isCodexSubscriptionAuthJson,
  resolveCodexSourceHome,
  toWorkspaceEnvSegment as toEnvSegment,
} from './pair.js';

export const MAX_CLI_STDOUT_BYTES = 10 * 1024 * 1024;

export const SAFE_CHILD_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TERM',
  'NODE_EXTRA_CA_CERTS',
] as const;

function parseCodexRefreshMs(raw: string): number | null {
  try {
    const parsed = JSON.parse(raw) as { last_refresh?: unknown };
    if (typeof parsed.last_refresh === 'string' && parsed.last_refresh.trim()) {
      const ts = Date.parse(parsed.last_refresh);
      return Number.isFinite(ts) ? ts : null;
    }
    if (typeof parsed.last_refresh === 'number' && Number.isFinite(parsed.last_refresh)) {
      return parsed.last_refresh;
    }
    return null;
  } catch {
    return null;
  }
}

function parseCodexAccountId(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as {
      tokens?: { account_id?: unknown; id_token?: unknown };
    };
    if (typeof parsed.tokens?.account_id === 'string' && parsed.tokens.account_id.trim()) {
      return `acct:${parsed.tokens.account_id.trim()}`;
    }
    if (typeof parsed.tokens?.id_token === 'string') {
      const parts = parsed.tokens.id_token.split('.');
      if (parts.length >= 2) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
          sub?: unknown;
          email?: unknown;
        };
        if (typeof payload.sub === 'string' && payload.sub.trim()) return `sub:${payload.sub.trim()}`;
        if (typeof payload.email === 'string' && payload.email.trim()) return `email:${payload.email.trim().toLowerCase()}`;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function syncRefreshedCodexAuth(sync: { srcAuth: string; dstAuth: string; originalContent: string }): boolean {
  if (!existsSync(sync.dstAuth) || !existsSync(sync.srcAuth)) return false;
  const updated = readFileSync(sync.dstAuth, 'utf8');
  if (updated === sync.originalContent || !isCodexSubscriptionAuthJson(updated)) return false;
  const origAcct = parseCodexAccountId(sync.originalContent);
  const updatedAcct = parseCodexAccountId(updated);
  if (origAcct !== null && updatedAcct !== origAcct) {
    return false;
  }
  const currentOnDisk = readFileSync(sync.srcAuth, 'utf8');
  if (currentOnDisk !== sync.originalContent) {
    const currentAcct = parseCodexAccountId(currentOnDisk);
    if (!origAcct || currentAcct !== origAcct || updatedAcct !== origAcct) {
      return false;
    }
    const currentTs = parseCodexRefreshMs(currentOnDisk);
    const updatedTs = parseCodexRefreshMs(updated);
    if (currentTs === null || updatedTs === null || updatedTs <= currentTs) {
      return false;
    }
  } else {
    const origTs = parseCodexRefreshMs(sync.originalContent);
    const updatedTs = parseCodexRefreshMs(updated);
    if (origTs !== null && updatedTs !== null && updatedTs < origTs) {
      return false;
    }
  }
  const tmpTarget = `${sync.srcAuth}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(tmpTarget, updated, { mode: 0o600 });
  renameSync(tmpTarget, sync.srcAuth);
  return true;
}

export interface BuiltChildEnv {
  env: NodeJS.ProcessEnv;
  codexAuthSync?: { srcAuth: string; dstAuth: string; originalContent: string };
}

// Strip hub/owner/other-seat credentials and isolate per-workspace persistent state directories.
// Non-personal workspaces fail closed unless explicit workspace-scoped CLI credentials/home are configured.
export function buildChildEnv(
  seatKind: 'claude' | 'agy' | 'codex',
  isolatedCwd: string,
  workspaceId: string,
  env: NodeJS.ProcessEnv = process.env,
): BuiltChildEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (env[key] !== undefined) clean[key] = env[key];
  }
  const xdgConfig = join(isolatedCwd, '.config');
  const xdgCache = join(isolatedCwd, '.cache');
  const xdgData = join(isolatedCwd, '.local', 'share');
  mkdirSync(xdgConfig, { recursive: true, mode: 0o700 });
  mkdirSync(xdgCache, { recursive: true, mode: 0o700 });
  mkdirSync(xdgData, { recursive: true, mode: 0o700 });
  clean.XDG_CONFIG_HOME = xdgConfig;
  clean.XDG_CACHE_HOME = xdgCache;
  clean.XDG_DATA_HOME = xdgData;

  const wsSeg = toEnvSegment(workspaceId);
  const wsHome = env[`COUNCIL_CLI_HOME_${wsSeg}`];
  const isPersonal = workspaceId === 'personal';

  if (wsHome) {
    clean.HOME = wsHome;
  } else if (!isPersonal) {
    clean.HOME = isolatedCwd;
  }

  let codexAuthSync: BuiltChildEnv['codexAuthSync'];
  if (seatKind === 'claude') {
    const claudeToken = env[`CLAUDE_CODE_OAUTH_TOKEN_${wsSeg}`] ?? (isPersonal ? env.CLAUDE_CODE_OAUTH_TOKEN : undefined);
    if (claudeToken) {
      clean.CLAUDE_CODE_OAUTH_TOKEN = claudeToken;
      clean.HOME = isolatedCwd;
    } else if (!isPersonal) {
      throw new Error(`Missing workspace-scoped Claude OAuth token (CLAUDE_CODE_OAUTH_TOKEN_${wsSeg}).`);
    }
  } else if (seatKind === 'codex') {
    const sourceCodexHome = resolveCodexSourceHome(workspaceId, env);
    if (!sourceCodexHome) {
      throw new Error(`Missing workspace-scoped Codex credentials (CODEX_HOME_${wsSeg} or COUNCIL_CLI_HOME_${wsSeg}).`);
    }
    const srcAuth = join(sourceCodexHome, 'auth.json');
    if (!existsSync(srcAuth)) {
      throw new Error(`Codex subscription auth.json not found for workspace '${workspaceId}' (refusing paid API fallback).`);
    }
    const originalContent = readFileSync(srcAuth, 'utf8');
    if (!isCodexSubscriptionAuthJson(originalContent)) {
      throw new Error('Codex auth.json uses API-key mode or lacks subscription OAuth tokens (zero silent paid spillover).');
    }
    const isolatedCodexHome = join(isolatedCwd, '.codex');
    mkdirSync(isolatedCodexHome, { recursive: true, mode: 0o700 });
    const dstAuth = join(isolatedCodexHome, 'auth.json');
    writeFileSync(dstAuth, originalContent, { mode: 0o600 });
    writeFileSync(join(isolatedCodexHome, 'config.toml'), '', { mode: 0o600 });
    clean.CODEX_HOME = isolatedCodexHome;
    clean.HOME = isolatedCwd;
    codexAuthSync = { srcAuth, dstAuth, originalContent };
  } else if (seatKind === 'agy') {
    if (!isPersonal && !wsHome) {
      throw new Error(`Missing workspace-scoped Antigravity credentials (COUNCIL_CLI_HOME_${wsSeg}).`);
    }
  }
  return { env: clean, codexAuthSync };
}

export function resolveConcreteModel(
  cliKind: 'claude' | 'agy' | 'codex' | 'ollama',
  requestedModelId: string | undefined,
  defaults: { codexModel: string; ollamaModel: string },
): string | null {
  const trimmed = (requestedModelId ?? '').trim();
  const isGeneric = !trimmed || trimmed === 'vendor-managed' || trimmed === 'default';
  if (!isGeneric) {
    if (!SAFE_MODEL_SLUG_RE.test(trimmed)) {
      throw new Error(`Invalid assigned model slug '${trimmed}' for CLI '${cliKind}'.`);
    }
    return trimmed;
  }
  if (cliKind === 'codex') return defaults.codexModel;
  if (cliKind === 'ollama') return defaults.ollamaModel;
  return null;
}

export function spawnCliWithStdin(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdinText?: string; timeoutMs: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let killedByTimeout = false;

    const timer = setTimeout(() => {
      killedByTimeout = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    }, options.timeoutMs);

    const finish = (err: Error | null, output?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(output ?? '');
    };

    child.stdout?.on('data', (buf: Buffer) => {
      totalBytes += buf.length;
      if (totalBytes > MAX_CLI_STDOUT_BYTES) {
        child.kill('SIGKILL');
        finish(new Error(`Local CLI '${command}' exceeded max stdout buffer (${MAX_CLI_STDOUT_BYTES} bytes).`));
        return;
      }
      chunks.push(buf);
    });
    child.stderr?.resume();

    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code ?? 'spawn_error';
      finish(new Error(`Local CLI '${command}' failed to start (code=${String(code)}).`));
    });

    child.on('close', (code, signal) => {
      if (code === 0 && !killedByTimeout) {
        finish(null, Buffer.concat(chunks).toString('utf8'));
        return;
      }
      finish(
        new Error(
          `Local CLI '${command}' failed (code=${String(code ?? 'null')}, signal=${String(signal ?? 'none')}, timeout=${killedByTimeout}).`,
        ),
      );
    });

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.stdinText, 'utf8');
    }
  });
}
