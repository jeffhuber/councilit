#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { AllowedAttachmentMime, Council, DeliberationDepth, ProblemCategory, SeatConfig, WorkspaceId } from '@councilit/shared';

export interface CliDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
}

const DEFAULT_HUB_URL = 'https://councilit.ai';
const WORKSPACES = new Set<WorkspaceId>(['personal', 'family', 'angel', 'triatomic']);
const DEPTHS = new Set<DeliberationDepth>(['quick', 'thorough']);
const CATEGORIES = new Set<ProblemCategory>(['consumer', 'code_review', 'hardware', 'strategy', 'ui_design', 'general']);
const EXPORT_FORMATS = new Set(['md', 'pdf', 'html'] as const);
const WAIT_DONE = new Set<Council['status']>(['ready_to_accept', 'needs_evidence', 'needs_preference', 'degraded', 'accepted']);
const MAX_CLI_ATTACHMENTS = 6;
const MAX_CLI_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const EXT_TO_MIME: Record<string, AllowedAttachmentMime> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.md': 'text/plain', '.markdown': 'text/plain', '.diff': 'text/plain', '.patch': 'text/plain',
  '.json': 'text/plain', '.csv': 'text/plain', '.log': 'text/plain', '.yaml': 'text/plain', '.yml': 'text/plain',
  '.ts': 'text/plain', '.tsx': 'text/plain', '.js': 'text/plain', '.mjs': 'text/plain', '.py': 'text/plain', '.sql': 'text/plain', '.sh': 'text/plain',
};
const HELP = `Usage: councilit <command> [options]
  start "<problem>" [--title "..."] [--workspace personal] [--depth quick|thorough] [--category general] [--attach <path>]... [--web] [--paid] [--budget 10] [--wait] [--json]
  status <councilId> [--json]  |  steer <councilId> "<message>"  |  accept <councilId> --hash <draftHash>
  export <councilId> [--format md|pdf|html] [--mode executive|dossier] [--out <path>]
Options: --hub <url> (COUNCIL_HUB_URL)  --token <tok> (COUNCIL_API_TOKEN|COUNCIL_OWNER_KEY)  --allow-insecure-http  -h,--help`;

async function loadCliAttachments(paths: string[]): Promise<Array<{ filename: string; mimeType: AllowedAttachmentMime; contentBase64: string }>> {
  if (paths.length > MAX_CLI_ATTACHMENTS) throw new Error(`At most ${MAX_CLI_ATTACHMENTS} --attach files are allowed per council.`);
  const out: Array<{ filename: string; mimeType: AllowedAttachmentMime; contentBase64: string }> = [];
  for (const rawPath of paths) {
    const p = rawPath.trim();
    if (!p) throw new Error('Empty --attach path.');
    const ext = extname(p).toLowerCase();
    const mimeType = EXT_TO_MIME[ext];
    if (!mimeType) throw new Error(`Unsupported --attach file extension "${ext || '(none)'}" for "${p}".`);
    const info = await stat(p);
    if (!info.isFile()) throw new Error(`Attachment "${p}" is not a regular file.`);
    if (info.size === 0) throw new Error(`Attachment "${p}" is empty.`);
    if (info.size > MAX_CLI_ATTACHMENT_BYTES) throw new Error(`Attachment "${p}" exceeds ${MAX_CLI_ATTACHMENT_BYTES} bytes.`);
    const buf = await readFile(p);
    if (buf.byteLength === 0) throw new Error(`Attachment "${p}" is empty.`);
    if (buf.byteLength > MAX_CLI_ATTACHMENT_BYTES) throw new Error(`Attachment "${p}" exceeds ${MAX_CLI_ATTACHMENT_BYTES} bytes.`);
    out.push({ filename: basename(p), mimeType, contentBase64: buf.toString('base64') });
  }
  return out;
}

export function resolveHubUrl(raw: string, allowInsecureHttp: boolean): string {
  let p: URL;
  try { p = new URL(raw.trim()); } catch { throw new Error(`Invalid hub URL: "${raw}"`); }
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

function buildSeats(paid: boolean, hosted?: { anthropic?: boolean; openai?: boolean; google?: boolean }): { chairSeatId: string; seats: SeatConfig[] } {
  if (!paid) {
    const rows: Array<[string, string, string, SeatConfig['role']]> = [['claude-chair', 'Claude Code (Chair)', 'anthropic', 'chair'], ['claude-code', 'Claude Code', 'anthropic', 'proposer'], ['codex', 'Codex CLI', 'openai', 'proposer'], ['antigravity', 'Antigravity CLI', 'google', 'proposer']];
    return { chairSeatId: 'claude-chair', seats: rows.map(([seatId, displayName, vendor, role]) => ({ seatId, displayName, vendor, modelId: 'vendor-managed', wakeMode: 'push_runner', role, leaseSeconds: 600 })) };
  }
  const all: Array<[string, string, 'anthropic' | 'openai' | 'google']> = [['cloud-claude', 'Claude', 'anthropic'], ['cloud-openai', 'OpenAI', 'openai'], ['cloud-gemini', 'Gemini', 'google']];
  const enabled = all.filter(([, , v]) => !hosted || hosted[v] !== false);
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
        web: { type: 'boolean', default: false }, paid: { type: 'boolean', default: false }, budget: { type: 'string' },
        wait: { type: 'boolean', default: false }, json: { type: 'boolean', default: false }, hash: { type: 'string' },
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
  const explicitToken = String(v.token ?? env.COUNCIL_API_TOKEN ?? '').trim();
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
      if (!WORKSPACES.has(workspaceId)) { err(`Invalid --workspace "${workspaceId}".`); return 1; }
      if (!DEPTHS.has(deliberationDepth)) { err(`Invalid --depth "${deliberationDepth}" (quick|thorough).`); return 1; }
      if (category !== undefined && !CATEGORIES.has(category)) { err(`Invalid --category "${category}".`); return 1; }
      const allowPaidCloudSeats = Boolean(v.paid);
      const budgetCapUsd = v.budget !== undefined ? Number(v.budget) : (allowPaidCloudSeats ? 10 : 0);
      if (!Number.isFinite(budgetCapUsd) || budgetCapUsd < 0 || (allowPaidCloudSeats && budgetCapUsd > 20)) { err('Invalid --budget (must be 0..20 for hosted cloud seats).'); return 1; }
      let hostedProviders: { anthropic?: boolean; openai?: boolean; google?: boolean } | undefined;
      if (allowPaidCloudSeats) {
        const capRes = await apiRequest(fetchImpl, `${hubUrl}/api/capabilities?workspace=${encodeURIComponent(workspaceId)}`, token);
        if (capRes.ok && capRes.json?.hostedProviders && typeof capRes.json.hostedProviders === 'object') {
          hostedProviders = capRes.json.hostedProviders as { anthropic?: boolean; openai?: boolean; google?: boolean };
        }
      }
      const attachments = Array.isArray(v.attach) && v.attach.length > 0 ? await loadCliAttachments(v.attach.map(String)) : undefined;
      const derived = (problem.split(/\r?\n/)[0] ?? '').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
      const title = typeof v.title === 'string' && v.title.trim().length >= 2 ? v.title.trim() : derived.length >= 2 ? derived : 'Council Deliberation';
      const { chairSeatId, seats } = buildSeats(allowPaidCloudSeats, hostedProviders);
      const res = await apiRequest(fetchImpl, `${hubUrl}/api/councils`, token, {
        method: 'POST',
        body: { workspaceId, title, problem, ...(category ? { category } : {}), ...(attachments ? { attachments } : {}), deliberationDepth, enableWebGrounding: Boolean(v.web), allowPaidCloudSeats, budgetCapUsd, chairSeatId, seats },
      });
      if (!res.ok) return fail(res);
      const council = res.json?.council as Council | undefined;
      if (!council?.id) { err('Unexpected server response: missing council.'); return 1; }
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
