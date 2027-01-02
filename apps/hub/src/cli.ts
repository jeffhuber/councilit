#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { lstat, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { MAX_HOSTED_CLOUD_BUDGET_CAP_USD, type AllowedAttachmentMime, type Council, type DeliberationDepth, type EvidenceSourceRef, type EvidenceTier, type ProblemCategory, type SeatConfig, type WorkspaceId } from '@councilit/shared';
import type { DoctorDeps } from './cli-doctor.js';

export interface CliDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
  doctorDeps?: Partial<DoctorDeps>;
}

const DEFAULT_HUB_URL = 'https://councilit.ai';
const WORKSPACE_RE = /^[a-z0-9](?:[a-z0-9]|_(?=[a-z0-9])){0,31}$/;
const DEPTHS = new Set<DeliberationDepth>(['quick', 'thorough']);
const CATEGORIES = new Set<ProblemCategory>(['consumer', 'code_review', 'hardware', 'strategy', 'ui_design', 'general']);
const EXPORT_FORMATS = new Set(['md', 'pdf', 'html'] as const);
const WAIT_DONE = new Set<Council['status']>(['ready_to_accept', 'needs_evidence', 'needs_preference', 'degraded', 'accepted']);
const MAX_CLI_ATTACHMENTS = 200;
const MAX_CLI_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '__pycache__']);
const EXT_TO_MIME: Record<string, AllowedAttachmentMime> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.pdf': 'application/pdf',
  '.html': 'text/html', '.htm': 'text/html', '.svg': 'image/svg+xml', '.css': 'text/css',
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown', '.diff': 'text/plain', '.patch': 'text/plain',
  '.json': 'application/json', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.xml': 'application/xml', '.rtf': 'application/rtf',
  '.log': 'text/plain', '.yaml': 'text/yaml', '.yml': 'text/yaml', '.toml': 'text/plain',
  '.ts': 'text/plain', '.tsx': 'text/plain', '.js': 'text/plain', '.jsx': 'text/plain', '.mjs': 'text/plain', '.cjs': 'text/plain',
  '.py': 'text/plain', '.go': 'text/plain', '.rs': 'text/plain', '.sql': 'text/plain', '.sh': 'text/plain',
};
const HELP = `Usage: councilit <command> [options]
  start "<problem>" [--title "..."] [--workspace personal] [--depth quick|thorough] [--category general] [--attach <path>]... [--defer] [--web] [--paid] [--budget 10] [--wait] [--json]
  attach <councilId> <file-or-dir>... [--git-root <dir>] [--tier required|supporting] [--launch] [--json]
  status <councilId> [--json]  |  steer <councilId> "<message>"  |  accept <councilId> --hash <draftHash>
  export <councilId> [--format md|pdf|html] [--mode executive|dossier] [--out <path>]
  doctor [--workspace personal] [--smoke] [--json]
Options: --hub <url> (COUNCIL_HUB_URL)  --token <tok> (COUNCIL_API_TOKEN|COUNCIL_TOKEN|COUNCIL_OWNER_KEY)  --allow-insecure-http  -h,--help`;

interface CliAttachmentPayload {
  filename: string;
  mimeType: AllowedAttachmentMime;
  contentBase64: string;
  tier?: EvidenceTier;
  sourceRef?: EvidenceSourceRef;
}

function detectGitContext(gitRoot: string): { root: string; repo?: string; commitSha?: string } | null {
  const rootRes = spawnSync('git', ['-C', gitRoot, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (rootRes.status !== 0 || !rootRes.stdout.trim()) return null;
  const root = rootRes.stdout.trim();
  const shaRes = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const commitSha = shaRes.status === 0 && /^[0-9a-f]{7,40}$/i.test(shaRes.stdout.trim()) ? shaRes.stdout.trim() : undefined;
  const remRes = spawnSync('git', ['-C', root, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8' });
  let repo: string | undefined;
  if (remRes.status === 0 && remRes.stdout.trim()) {
    const raw = remRes.stdout.trim().replace(/\.git$/, '');
    const m = raw.match(/[:/]([^/:@]+\/[^/:@]+)$/);
    if (m?.[1]) repo = m[1];
  }
  return { root, ...(repo ? { repo } : {}), ...(commitSha ? { commitSha } : {}) };
}

async function collectFiles(paths: string[], maxFiles: number): Promise<{ files: string[]; skipped: number }> {
  const files: string[] = [];
  let skipped = 0;
  const walk = async (target: string, fromDir: boolean): Promise<void> => {
    const st = await lstat(target);
    if (st.isSymbolicLink()) { skipped += 1; return; }
    if (st.isDirectory()) {
      const entries = (await readdir(target)).sort();
      for (const name of entries) {
        if (name.startsWith('.') || SKIP_DIRS.has(name)) { skipped += 1; continue; }
        await walk(join(target, name), true);
      }
      return;
    }
    if (!st.isFile()) { skipped += 1; return; }
    const ext = extname(target).toLowerCase();
    if (!EXT_TO_MIME[ext]) {
      if (fromDir) { skipped += 1; return; }
      throw new Error(`Unsupported file extension "${ext || '(none)'}" for "${target}".`);
    }
    if (files.length >= maxFiles) throw new Error(`At most ${maxFiles} files can be attached per council.`);
    files.push(target);
  };
  for (const rawPath of paths) {
    const p = rawPath.trim();
    if (!p) throw new Error('Empty attachment path.');
    await walk(resolve(p), false);
  }
  return { files, skipped };
}

async function loadCliAttachments(
  paths: string[],
  opts?: { tier?: EvidenceTier; gitRoot?: string },
): Promise<{ items: CliAttachmentPayload[]; skipped: number }> {
  const { files, skipped } = await collectFiles(paths, MAX_CLI_ATTACHMENTS);
  const gitCtx = opts?.gitRoot ? detectGitContext(resolve(opts.gitRoot)) : null;
  const items: CliAttachmentPayload[] = [];
  for (const p of files) {
    const ext = extname(p).toLowerCase();
    const mimeType = EXT_TO_MIME[ext]!;
    const info = await stat(p);
    if (info.size === 0) throw new Error(`Attachment "${p}" is empty.`);
    if (info.size > MAX_CLI_ATTACHMENT_BYTES) throw new Error(`Attachment "${p}" exceeds ${MAX_CLI_ATTACHMENT_BYTES} bytes.`);
    const buf = await readFile(p);
    if (buf.byteLength === 0 || buf.byteLength > MAX_CLI_ATTACHMENT_BYTES) throw new Error(`Attachment "${p}" size is invalid.`);
    let sourceRef: EvidenceSourceRef | undefined;
    if (gitCtx) {
      const rel = relative(gitCtx.root, p).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..')) {
        sourceRef = { type: 'github', ...(gitCtx.repo ? { repo: gitCtx.repo } : {}), ...(gitCtx.commitSha ? { commitSha: gitCtx.commitSha } : {}), path: rel };
      }
    }
    items.push({
      filename: basename(p),
      mimeType,
      contentBase64: buf.toString('base64'),
      ...(opts?.tier ? { tier: opts.tier } : {}),
      ...(sourceRef ? { sourceRef } : {}),
    });
  }
  return { items, skipped };
}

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

function validateCouncilId(id: string | undefined): string {
  const v = (id ?? '').trim();
  if (!v || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v) || v.includes('..')) throw new Error('A valid <councilId> is required.');
  return v;
}

function buildSeats(
  paid: boolean,
  hosted?: { anthropic?: boolean; openai?: boolean; google?: boolean; xaiAutoEnabled?: boolean },
): { chairSeatId: string; seats: SeatConfig[] } {
  if (!paid) {
    const rows: Array<[string, string, string, SeatConfig['role']]> = [['claude-chair', 'Claude Code (Chair)', 'anthropic', 'chair'], ['claude-code', 'Claude Code', 'anthropic', 'proposer'], ['codex', 'Codex CLI', 'openai', 'proposer'], ['antigravity', 'Antigravity CLI', 'google', 'proposer']];
    return { chairSeatId: 'claude-chair', seats: rows.map(([seatId, displayName, vendor, role]) => ({ seatId, displayName, vendor, modelId: 'vendor-managed', wakeMode: 'push_runner', role, leaseSeconds: 600 })) };
  }
  const all: Array<[string, string, 'anthropic' | 'openai' | 'google']> = [['cloud-claude', 'Claude', 'anthropic'], ['cloud-openai', 'OpenAI', 'openai'], ['cloud-gemini', 'Gemini', 'google']];
  const enabled: Array<[string, string, string]> = all.filter(([, , v]) => !hosted || hosted[v] !== false);
  if (hosted?.xaiAutoEnabled) enabled.push(['cloud-grok', 'Grok (xAI)', 'xai']);
  if (enabled.length === 0) throw new Error('No hosted cloud API providers are configured on this Hub.');
  return {
    chairSeatId: 'hub-chair',
    seats: [{ seatId: 'hub-chair', displayName: 'Hub Chair', vendor: enabled[0][2], modelId: 'vendor-managed', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 }, ...enabled.map(([seatId, displayName, vendor]): SeatConfig => ({ seatId, displayName, vendor, modelId: 'vendor-managed', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 }))],
  };
}

async function apiRequest(fetchImpl: typeof fetch, url: string, token: string, init: { method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  const body = init.body !== undefined ? ((headers['Content-Type'] = 'application/json'), JSON.stringify(init.body)) : undefined;
  const res = await fetchImpl(url, { method: init.method ?? 'GET', headers, body, redirect: 'error' });
  const bytes = new Uint8Array(await res.arrayBuffer());
  const text = Buffer.from(bytes).toString('utf8');
  let json: Record<string, unknown> | null = null;
  if ((res.headers.get('content-type') ?? '').includes('application/json')) {
    try { const p = JSON.parse(text); if (p && typeof p === 'object') json = p as Record<string, unknown>; } catch { /* ignore */ }
  }
  return { status: res.status, ok: res.ok, json, text, bytes };
}

function formatApiFailure(res: { status: number; json: Record<string, unknown> | null; text: string }): { code: number; message: string } {
  if (res.status === 422 && res.json?.error === 'sensitive_data_detected') {
    const details = (Array.isArray(res.json.matches) ? res.json.matches : []).filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
      .map((r) => `  - [${String(r.field ?? 'field')}] ${String(r.label ?? r.kind ?? 'sensitive')} (${String(r.preview ?? 'redacted')})`);
    return { code: 2, message: ['Blocked (HTTP 422): sensitive data detected. Redact before retrying (CLI never auto-bypasses PII checks).', ...details].join('\n') };
  }
  return { code: 1, message: `Request failed (HTTP ${res.status}): ${typeof res.json?.error === 'string' ? res.json.error : res.text.trim() || `HTTP ${res.status}`}` };
}

function formatStatus(c: Council): string {
  const latest = c.drafts[c.drafts.length - 1];
  const openQs = c.ownerQueue.filter((q) => q.status === 'open');
  return [
    `Council: ${c.id} — ${c.title}`,
    `Status: ${c.status} (brief rev ${c.briefRevision}, round ${c.round}/${c.maxRounds})`,
    `Seats (${c.seats.length}): ${c.seats.map((s) => `${s.seatId}(${s.role},${s.vendor})`).join(', ')}`,
    `Latest draft: ${latest ? `v${latest.version} ${latest.draftHash}` : 'none'}`,
    `Spend: $${(c.spentUsd ?? 0).toFixed(2)} / $${c.budgetCapUsd.toFixed(2)}`,
    `Open questions (${openQs.length}):${openQs.length === 0 ? ' none' : ''}`,
    ...openQs.map((q) => `  - [${q.actionType}] ${q.question}`),
  ].join('\n');
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const out = deps.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const err = deps.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: {
        hub: { type: 'string' }, token: { type: 'string' }, 'allow-insecure-http': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false }, title: { type: 'string' }, workspace: { type: 'string', default: 'personal' },
        depth: { type: 'string', default: 'quick' }, category: { type: 'string' }, attach: { type: 'string', multiple: true },
        defer: { type: 'boolean', default: false }, launch: { type: 'boolean', default: false },
        'git-root': { type: 'string' }, tier: { type: 'string' },
        web: { type: 'boolean', default: false }, paid: { type: 'boolean', default: false }, budget: { type: 'string' },
        wait: { type: 'boolean', default: false }, json: { type: 'boolean', default: false }, smoke: { type: 'boolean', default: false }, hash: { type: 'string' },
        format: { type: 'string', default: 'md' }, mode: { type: 'string', default: 'executive' }, out: { type: 'string' },
      },
    });
  } catch (e) { err(e instanceof Error ? e.message : 'Invalid CLI arguments.'); return 1; }

  const [cmd, ...rest] = parsed.positionals;
  const v = parsed.values;
  if (v.help || !cmd || cmd === 'help') { out(HELP); return 0; }

  const explicitHub = typeof v.hub === 'string' && v.hub.trim() !== '' ? v.hub : (env.COUNCIL_HUB_URL ?? '').trim();
  let hubUrl: string;
  try { hubUrl = resolveHubUrl(explicitHub || DEFAULT_HUB_URL, Boolean(v['allow-insecure-http'])); }
  catch (e) { err(e instanceof Error ? e.message : 'Invalid hub URL.'); return 1; }
  if (cmd === 'doctor') {
    if (rest.length > 0) { err('Usage: councilit doctor [--workspace personal] [--smoke] [--json]'); return 1; }
    const workspaceId = String(v.workspace ?? 'personal').trim().toLowerCase();
    if (!WORKSPACE_RE.test(workspaceId)) { err(`Invalid --workspace "${workspaceId}".`); return 1; }
    const { runDoctorCommand } = await import('./cli-doctor.js');
    const { code } = await runDoctorCommand(
      { hubUrl, explicitHub: Boolean(explicitHub), allowInsecureHttp: Boolean(v['allow-insecure-http']), token: typeof v.token === 'string' ? v.token : undefined, workspaceId, smoke: Boolean(v.smoke), json: Boolean(v.json) },
      { env, fetchImpl, stdout: out, ...deps.doctorDeps },
    );
    return code;
  }
  const explicitToken = (typeof v.token === 'string' ? v.token.trim() : '') || env.COUNCIL_API_TOKEN?.trim() || env.COUNCIL_TOKEN?.trim() || '';
  const ownerFallback = (env.COUNCIL_OWNER_KEY ?? '').trim();
  if (!explicitToken && ownerFallback && !explicitHub) {
    err(`Refusing to send COUNCIL_OWNER_KEY to default public hub (${DEFAULT_HUB_URL}). Set COUNCIL_API_TOKEN or explicitly pass --hub / COUNCIL_HUB_URL.`);
    return 1;
  }
  const token = explicitToken || ownerFallback;
  if (!token) { err('Missing API token. Set COUNCIL_API_TOKEN (or COUNCIL_OWNER_KEY) or pass --token.'); return 1; }
  const fail = (res: { status: number; json: Record<string, unknown> | null; text: string }) => { const f = formatApiFailure(res); err(f.message); return f.code; };

  try {
    if (cmd === 'start') {
      const problem = rest.join(' ').trim();
      if (problem.length < 5) { err('Usage: councilit start "<problem>" (at least 5 characters).'); return 1; }
      const workspaceId = String(v.workspace ?? 'personal') as WorkspaceId;
      const deliberationDepth = String(v.depth ?? 'quick') as DeliberationDepth;
      const category = v.category !== undefined ? (String(v.category) as ProblemCategory) : undefined;
      if (!WORKSPACE_RE.test(workspaceId)) { err(`Invalid --workspace "${workspaceId}".`); return 1; }
      if (!DEPTHS.has(deliberationDepth)) { err(`Invalid --depth "${deliberationDepth}" (quick|thorough).`); return 1; }
      if (category !== undefined && !CATEGORIES.has(category)) { err(`Invalid --category "${category}".`); return 1; }
      const allowPaidCloudSeats = Boolean(v.paid);
      const budgetCapUsd = v.budget !== undefined ? Number(v.budget) : (allowPaidCloudSeats ? 10 : 0);
      if (!Number.isFinite(budgetCapUsd) || budgetCapUsd < 0 || (allowPaidCloudSeats && budgetCapUsd > MAX_HOSTED_CLOUD_BUDGET_CAP_USD)) { err(`Invalid --budget (must be 0..${MAX_HOSTED_CLOUD_BUDGET_CAP_USD} for hosted cloud seats).`); return 1; }
      let hostedProviders: { anthropic?: boolean; openai?: boolean; google?: boolean; xaiAutoEnabled?: boolean } | undefined;
      if (allowPaidCloudSeats) {
        const capRes = await apiRequest(fetchImpl, `${hubUrl}/api/capabilities?workspace=${encodeURIComponent(workspaceId)}`, token);
        if (capRes.ok && capRes.json?.hostedProviders && typeof capRes.json.hostedProviders === 'object') {
          hostedProviders = {
            ...(capRes.json.hostedProviders as { anthropic?: boolean; openai?: boolean; google?: boolean }),
            ...(capRes.json.xaiAutoEnabled === true ? { xaiAutoEnabled: true } : {}),
          };
        }
      }
      const loaded = Array.isArray(v.attach) && v.attach.length > 0 ? await loadCliAttachments(v.attach.map(String)) : null;
      if (loaded && loaded.items.length === 0) { err('No supported files found in --attach path(s).'); return 1; }
      const allAtts = loaded?.items ?? [];
      const totalB64 = allAtts.reduce((s, a) => s + a.contentBase64.length, 0);
      const needsStaged = allAtts.length > 8 || totalB64 > 9_000_000;
      const derived = (problem.split(/\r?\n/)[0] ?? '').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
      const title = typeof v.title === 'string' && v.title.trim().length >= 2 ? v.title.trim() : derived.length >= 2 ? derived : 'Council Deliberation';
      const { chairSeatId, seats } = buildSeats(allowPaidCloudSeats, hostedProviders);
      const res = await apiRequest(fetchImpl, `${hubUrl}/api/councils`, token, {
        method: 'POST',
        body: {
          workspaceId, title, problem, ...(category ? { category } : {}),
          ...(!needsStaged && allAtts.length > 0 ? { attachments: allAtts } : {}),
          ...(v.defer || needsStaged ? { deferStart: true } : {}),
          deliberationDepth, enableWebGrounding: Boolean(v.web), allowPaidCloudSeats, budgetCapUsd, chairSeatId, seats,
        },
      });
      if (!res.ok) return fail(res);
      let council = res.json?.council as Council | undefined;
      if (!council?.id) { err('Unexpected server response: missing council.'); return 1; }
      if (needsStaged) {
        let b: CliAttachmentPayload[] = [];
        let bBytes = 0;
        const sendBatch = async (): Promise<number> => {
          if (b.length === 0) return 0;
          const upRes = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(council!.id)}/evidence`, token, { method: 'POST', body: { attachments: b } });
          b = []; bBytes = 0;
          if (!upRes.ok) return fail(upRes);
          if (!Array.isArray(upRes.json?.added)) { err('Unexpected server response: missing evidence upload confirmation.'); return 1; }
          return 0;
        };
        for (const item of allAtts) {
          if (b.length >= 8 || (b.length > 0 && bBytes + item.contentBase64.length > 9_000_000)) {
            const c = await sendBatch(); if (c !== 0) return c;
          }
          b.push(item); bBytes += item.contentBase64.length;
        }
        const fc = await sendBatch(); if (fc !== 0) return fc;
        if (!v.defer) {
          const lRes = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(council.id)}/launch`, token, { method: 'POST' });
          if (!lRes.ok) return fail(lRes);
          const launched = lRes.json?.council as Council | undefined;
          if (!launched?.id) { err('Unexpected server response: missing launched council.'); return 1; }
          council = launched;
        }
      }
      const warRoomUrl = `${hubUrl}/?council=${encodeURIComponent(council.id)}`;
      if (!v.wait) {
        out(v.json ? JSON.stringify({ councilId: council.id, status: council.status, warRoomUrl }) : `Council ID: ${council.id}\nStatus: ${council.status}\nWar Room: ${warRoomUrl}`);
        return 0;
      }
      if (!v.json) out(`Council ID: ${council.id}\nStatus: ${council.status}\nWar Room: ${warRoomUrl}`);
      const deadline = Date.now() + (deps.waitTimeoutMs ?? 600_000);
      let current = council;
      while (!WAIT_DONE.has(current.status) && current.status !== 'killed') {
        if (Date.now() >= deadline) { err(`Timed out waiting for council ${council.id} (status: ${current.status}).`); return 1; }
        await sleep(deps.pollIntervalMs ?? 3000);
        const pollRes = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(council.id)}`, token);
        if (!pollRes.ok) return fail(pollRes);
        current = pollRes.json?.council as Council;
      }
      if (current.status === 'killed') { err(`Council ${council.id} was killed.`); return 1; }
      const expRes = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(council.id)}/export.md?mode=executive`, token);
      if (!expRes.ok) return fail(expRes);
      const executiveMarkdown = expRes.text.trimEnd();
      out(v.json ? JSON.stringify({ councilId: council.id, status: current.status, warRoomUrl, executiveMarkdown }) : `\n${executiveMarkdown}`);
      return 0;
    }
    if (cmd === 'attach') {
      const id = validateCouncilId(rest[0]);
      const targets = rest.slice(1);
      if (targets.length === 0) { err('Usage: councilit attach <councilId> <file-or-dir>... [--git-root <dir>] [--tier required|supporting] [--launch]'); return 1; }
      const tier = typeof v.tier === 'string' && v.tier.trim() ? (v.tier.trim() as EvidenceTier) : undefined;
      if (tier && tier !== 'required' && tier !== 'supporting') { err('Invalid --tier (required|supporting).'); return 1; }
      const { items, skipped } = await loadCliAttachments(targets, { tier, gitRoot: typeof v['git-root'] === 'string' ? v['git-root'] : undefined });
      if (items.length === 0) { err('No supported files found in target path(s).'); return 1; }
      let addedCount = 0;
      let dedupCount = 0;
      let latestRev = 0;
      let batch: CliAttachmentPayload[] = [];
      let batchBytes = 0;
      const flush = async (): Promise<number> => {
        if (batch.length === 0) return 0;
        const upRes = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(id)}/evidence`, token, {
          method: 'POST', body: { attachments: batch },
        });
        batch = [];
        batchBytes = 0;
        if (!upRes.ok) return fail(upRes);
        if (!Array.isArray(upRes.json?.added) || typeof upRes.json?.evidenceRevision !== 'number') {
          err('Unexpected server response: missing evidence upload confirmation.');
          return 1;
        }
        addedCount += upRes.json.added.length;
        dedupCount += Array.isArray(upRes.json.deduplicated) ? upRes.json.deduplicated.length : 0;
        latestRev = upRes.json.evidenceRevision;
        return 0;
      };
      for (const item of items) {
        if (batch.length >= 8 || (batch.length > 0 && batchBytes + item.contentBase64.length > 9_000_000)) {
          const code = await flush();
          if (code !== 0) return code;
        }
        batch.push(item);
        batchBytes += item.contentBase64.length;
      }
      const flushCode = await flush();
      if (flushCode !== 0) return flushCode;
      let launchedStatus: string | undefined;
      if (v.launch) {
        const lRes = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(id)}/launch`, token, { method: 'POST' });
        if (!lRes.ok) return fail(lRes);
        const launched = lRes.json?.council as Council | undefined;
        if (!launched?.status) { err('Unexpected server response: missing launched council.'); return 1; }
        launchedStatus = launched.status;
      }
      out(
        v.json
          ? JSON.stringify({ councilId: id, addedCount, deduplicatedCount: dedupCount, skippedCount: skipped, evidenceRevision: latestRev, ...(launchedStatus ? { status: launchedStatus } : {}) })
          : `Attached ${addedCount} file(s) to ${id} (rev ${latestRev}${dedupCount ? `, ${dedupCount} deduplicated` : ''}${skipped ? `, ${skipped} skipped` : ''})${launchedStatus ? ` -> launched (${launchedStatus})` : ''}`,
      );
      return 0;
    }
    if (cmd === 'status') {
      const res = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(validateCouncilId(rest[0]))}`, token);
      if (!res.ok) return fail(res);
      out(v.json ? JSON.stringify(res.json, null, 2) : formatStatus(res.json?.council as Council));
      return 0;
    }
    if (cmd === 'steer') {
      const id = validateCouncilId(rest[0]);
      const message = rest.slice(1).join(' ').trim();
      if (!message) { err('Usage: councilit steer <councilId> "<message>"'); return 1; }
      const res = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(id)}/steer`, token, { method: 'POST', body: { message } });
      if (!res.ok) return fail(res);
      const c = res.json?.council as Council;
      out(`Steered ${c.id}: brief rev ${c.briefRevision}, status ${c.status}`);
      return 0;
    }
    if (cmd === 'accept') {
      const id = validateCouncilId(rest[0]);
      const draftHash = typeof v.hash === 'string' ? v.hash.trim() : '';
      if (!draftHash) { err('Explicit --hash <draftHash> is required to accept a council draft.'); return 1; }
      const res = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(id)}/accept`, token, { method: 'POST', body: { draftHash } });
      if (!res.ok) return fail(res);
      const a = res.json?.accepted as Council['accepted'];
      out(`Accepted ${id} draft v${a?.draftVersion ?? '?'} (${a?.draftHash ?? draftHash}) [${a?.scopeNote ?? 'text_only_no_external_action'}]`);
      return 0;
    }
    if (cmd === 'export') {
      const id = validateCouncilId(rest[0]);
      const format = String(v.format ?? 'md') as 'md' | 'pdf' | 'html';
      const mode = String(v.mode ?? 'executive');
      const outPath = typeof v.out === 'string' ? v.out.trim() : '';
      if (!EXPORT_FORMATS.has(format)) { err(`Invalid --format "${format}" (md|pdf|html).`); return 1; }
      if (format !== 'html' && mode !== 'executive' && mode !== 'dossier') { err(`Invalid --mode "${mode}" (executive|dossier).`); return 1; }
      if (format === 'pdf' && !outPath) { err('Refusing to write binary PDF to stdout; pass --out <path>.'); return 1; }
      const res = await apiRequest(fetchImpl, `${hubUrl}/api/councils/${encodeURIComponent(id)}/export.${format}${format === 'html' ? '' : `?mode=${encodeURIComponent(mode)}`}`, token);
      if (!res.ok) return fail(res);
      if (outPath) { await writeFile(outPath, res.bytes); out(`Exported ${format} (${res.bytes.byteLength} bytes) to ${outPath}`); }
      else { out(res.text.trimEnd()); }
      return 0;
    }
    err(`Unknown command "${cmd}". Run "councilit --help" for usage.`);
    return 1;
  } catch (e) { err(e instanceof Error ? e.message : String(e)); return 1; }
}

const isDirectEntry = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isDirectEntry) { runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; }); }
