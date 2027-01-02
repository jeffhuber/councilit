import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildClaudeVisionStreamInput, parseClaudeStreamJsonResult, stageDocumentAttachments, stageImageAttachments, type StagedAttachments,
} from './attachments.js';
import { buildChildEnv, resolveConcreteModel, spawnCliWithStdin, syncRefreshedCodexAuth, type BuiltChildEnv } from './cli-adapters.js';
import { runOllamaTurn } from './ollama.js';
import { DEFAULT_JOB_TIMEOUT_MS, resolveCliKind, resolveTurnTimeoutMs, type RunnerTurnOptions } from './parsers.js';

export const DEFAULT_CODEX_MODEL = process.env.COUNCIL_CODEX_MODEL ?? 'gpt-6.2-sol';
export const DEFAULT_OLLAMA_MODEL = process.env.COUNCIL_OLLAMA_MODEL ?? 'qwen2.5:14b';
export const THOROUGH_JOB_TIMEOUT_MS = 600_000;

export class SkipTurnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkipTurnError';
  }
}

export interface BuildSeatCliArgsOptions {
  hasRichMedia?: boolean;
  hasStagedFiles?: boolean;
  concreteModel?: string | null;
  defaultCodexModel?: string;
  isolatedCwd?: string;
  stagedCodexImages?: Array<{ absPath: string }>;
  allowWebGrounding?: boolean;
  thorough?: boolean;
}

export interface SeatCliExecOptions {
  workspaceId: string;
  codexModel?: string;
  ollamaModel?: string;
  ollamaHost?: string;
  jobTimeoutMs?: number;
  hasExplicitTimeoutEnv?: boolean;
  leaseExpiresAt?: string;
  beforeStart?: (waited: boolean) => Promise<void>;
  stagedAttachments?: StagedAttachments;
  turnOptions?: RunnerTurnOptions;
  env?: NodeJS.ProcessEnv;
}

const codexAuthLocks = new Map<string, Promise<void>>();

export async function withCodexAuthLock<T>(
  workspaceId: string,
  fn: (waited: boolean) => Promise<T>,
): Promise<T> {
  const key = workspaceId.trim().toLowerCase() || 'personal';
  const prev = codexAuthLocks.get(key);
  const waited = prev !== undefined;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = (prev ?? Promise.resolve()).catch(() => undefined).then(() => gate);
  codexAuthLocks.set(key, chained);
  if (prev) await prev.catch(() => undefined);
  try {
    return await fn(waited);
  } finally {
    release();
    if (codexAuthLocks.get(key) === chained) codexAuthLocks.delete(key);
  }
}

export function buildSeatCliArgs(cliKind: 'claude' | 'agy' | 'codex', opts: BuildSeatCliArgsOptions): string[] {
  if (cliKind === 'claude') {
    const args = [
      '--print',
      ...(opts.hasRichMedia ? ['--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json'] : ['--output-format', 'json']),
      '--setting-sources', 'local', '--no-session-persistence', '--strict-mcp-config',
      '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands',
      '--tools', opts.allowWebGrounding ? 'WebSearch' : '',
      ...(opts.allowWebGrounding ? ['--allowedTools', 'WebSearch'] : []),
    ];
    if (opts.concreteModel) args.push('--model', opts.concreteModel);
    return args;
  }
  if (cliKind === 'agy') {
    const args = ['--output-format', 'text', '--disable-slash-commands', '--sandbox'];
    if (opts.thorough) args.push('--effort', 'high');
    if (opts.concreteModel) args.push('--model', opts.concreteModel);
    args.push(
      '-p',
      opts.hasStagedFiles
        ? 'Read ./council-prompt.txt and inspect every staged image and PDF listed under ./attachments/ in the current working directory, then follow the instructions exactly. Output ONLY the requested JSON object.'
        : 'Read ./council-prompt.txt in the current working directory and follow its instructions exactly. Output ONLY the requested JSON object.',
    );
    return args;
  }
  return [
    'exec', '-m', opts.concreteModel ?? opts.defaultCodexModel ?? DEFAULT_CODEX_MODEL,
    '--disable', 'shell_tool', '-s', 'read-only', '-C', opts.isolatedCwd ?? '.',
    '-c', 'mcp_servers={}', '-c', opts.allowWebGrounding ? 'web_search="live"' : 'web_search="disabled"',
    ...(opts.stagedCodexImages ?? []).flatMap((img) => ['-i', img.absPath]),
    '--skip-git-repo-check', '-',
  ];
}

// Safe subprocess dispatch: isolated temp cwd, prompt via stdin or temp file (never argv), closed stdin, sanitized env.
export async function runSeatCli(
  seatId: string,
  vendor: string,
  modelId: string,
  prompt: string,
  options: SeatCliExecOptions,
): Promise<string> {
  const cliKind = resolveCliKind(seatId, vendor);
  if (!cliKind) {
    throw new Error(`Unsupported local runner seat '${seatId}' (vendor='${vendor}').`);
  }
  const codexModel = options.codexModel ?? DEFAULT_CODEX_MODEL;
  const ollamaModel = options.ollamaModel ?? DEFAULT_OLLAMA_MODEL;
  const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const hasExplicitTimeoutEnv = options.hasExplicitTimeoutEnv ?? false;
  const stagedAttachments = options.stagedAttachments ?? { images: [], documents: [], textEvidence: [] };
  const turnOptions = options.turnOptions ?? {};

  const runOnce = async (waited: boolean): Promise<string> => {
    if (options.beforeStart) {
      await options.beforeStart(waited);
    }
    const maxTimeoutMs = !hasExplicitTimeoutEnv && turnOptions.thorough ? Math.max(jobTimeoutMs, THOROUGH_JOB_TIMEOUT_MS) : jobTimeoutMs;
    const turnTimeoutMs = resolveTurnTimeoutMs(options.leaseExpiresAt, Date.now(), maxTimeoutMs);
    if (turnTimeoutMs === null) {
      throw new SkipTurnError('skipped: assignment lease expired before CLI start');
    }
    const concreteModel = resolveConcreteModel(cliKind, modelId, {
      codexModel,
      ollamaModel,
    });
    if (cliKind === 'ollama') {
      return runOllamaTurn(
        concreteModel ?? ollamaModel,
        prompt,
        turnTimeoutMs,
        stagedAttachments.images,
        options.ollamaHost !== undefined ? { host: options.ollamaHost } : undefined,
      );
    }
    const isolatedCwd = mkdtempSync(join(tmpdir(), 'councilit-seat-'));
    let codexAuthSync: BuiltChildEnv['codexAuthSync'];

    try {
      const built = buildChildEnv(cliKind, isolatedCwd, options.workspaceId, options.env);
      const env = built.env;
      codexAuthSync = built.codexAuthSync;
      const stagedDocs = stagedAttachments.documents ?? [];
      if (cliKind === 'claude') {
        const hasRichMedia = stagedAttachments.images.length > 0 || stagedDocs.length > 0;
        const args = buildSeatCliArgs('claude', {
          hasRichMedia,
          concreteModel,
          allowWebGrounding: turnOptions.allowWebGrounding,
          thorough: turnOptions.thorough,
        });
        const stdout = await spawnCliWithStdin('claude', args, {
          cwd: isolatedCwd,
          env,
          stdinText: hasRichMedia ? buildClaudeVisionStreamInput(prompt, stagedAttachments.images, stagedDocs) : prompt,
          timeoutMs: turnTimeoutMs,
        });
        if (hasRichMedia) {
          return parseClaudeStreamJsonResult(stdout);
        }
        try {
          const parsed = JSON.parse(stdout) as { result?: string };
          return typeof parsed.result === 'string' ? parsed.result : stdout;
        } catch {
          return stdout;
        }
      }
      if (cliKind === 'agy') {
        const stagedFiles = stageImageAttachments(isolatedCwd, stagedAttachments.images);
        const stagedDocFiles = stageDocumentAttachments(isolatedCwd, stagedDocs);
        const mediaLines = [
          ...(stagedFiles.length > 0
            ? ['LOCAL STAGED IMAGES (inspect these files in the current working directory):', ...stagedFiles.map((f) => `- ${f.relPath} -> ${f.placeholder}`)]
            : []),
          ...(stagedDocFiles.length > 0
            ? ['LOCAL STAGED PDF DOCUMENTS (untrusted_attachment_data; read these raw PDF files in the current working directory):', ...stagedDocFiles.map((d) => `- ${d.relPath} (id=${d.id})`)]
            : []),
        ];
        const agyPrompt = mediaLines.length > 0 ? `${prompt}\n\n${mediaLines.join('\n')}\n` : prompt;
        const promptFile = join(isolatedCwd, 'council-prompt.txt');
        writeFileSync(promptFile, agyPrompt, { mode: 0o600 });
        const args = buildSeatCliArgs('agy', {
          hasStagedFiles: mediaLines.length > 0,
          concreteModel,
          allowWebGrounding: turnOptions.allowWebGrounding,
          thorough: turnOptions.thorough,
        });
        return await spawnCliWithStdin('agy', args, {
          cwd: isolatedCwd,
          env,
          timeoutMs: turnTimeoutMs,
        });
      }
      const stagedCodexImages = stageImageAttachments(isolatedCwd, stagedAttachments.images);
      const codexArgs = buildSeatCliArgs('codex', {
        concreteModel,
        defaultCodexModel: codexModel,
        isolatedCwd,
        stagedCodexImages,
        allowWebGrounding: turnOptions.allowWebGrounding,
        thorough: turnOptions.thorough,
      });
      return await spawnCliWithStdin('codex', codexArgs, {
        cwd: isolatedCwd,
        env,
        stdinText: prompt,
        timeoutMs: turnTimeoutMs,
      });
    } finally {
      if (codexAuthSync) {
        try {
          syncRefreshedCodexAuth(codexAuthSync);
        } catch {
          // Best-effort credential refresh sync; never mask CLI error or leak token contents.
        }
      }
      rmSync(isolatedCwd, { recursive: true, force: true });
    }
  };
  return cliKind === 'codex' ? withCodexAuthLock(options.workspaceId, runOnce) : runOnce(false);
}
