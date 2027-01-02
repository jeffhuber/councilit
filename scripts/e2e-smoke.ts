import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAllowedSmokeRequestUrl, LOOPBACK_HOSTS, redactUrlForLog } from './smoke-url-guard.mjs';

export const DEFAULT_E2E_TIMEOUT_MS = 20_000, MIN_E2E_TIMEOUT_MS = 3_000, MAX_E2E_TIMEOUT_MS = 90_000;
export const SYNTHETIC_OWNER_EMAIL = 'e2e-owner@example.test';
export interface E2eSmokeArgs { outDir: string | null; timeoutMs: number; help: boolean }
export interface E2eScenarioResult { id: string; ok: boolean; latencyMs: number; detail: string; screenshotPath?: string | null }
export interface E2eApiLifecycleSummary {
  bootstrapEmail: string; goldenCouncilId: string; goldenStatus: string; goldenDraftHash: string; exportMarkdownBytes: number;
  evidenceCouncilId: string; evidenceAttachmentId: string; evidenceRevisionAfterReconsider: number; briefRevisionAfterSteer: number;
  stalePostRejected: boolean; staleRecoverStatus: number; confidentialCouncilId: string; confidentialShareStatus: number;
  degradedCouncilId: string; degradedBlockerCode: string;
}
interface HubLike { server: Server; close(): Promise<void> }
type CreateHubAppFn = (opts: Record<string, unknown>) => HubLike;
type StoreCtor = new () => { init(): Promise<void> };
type UiStep = 'sealed' | 'unsealed' | 'evidence' | 'reconsidered' | 'steered' | 'confidential' | 'degraded';
interface LifecycleHooks {
  scenarioTimeoutMs?: number;
  bootstrap?: (baseUrl: string, ownerKey: string) => Promise<string>;
  acceptAndExport?: (cid: string) => Promise<string>;
  assertUi?: (step: UiStep, cid: string) => Promise<void>;
  onScenarioComplete?: (id: string, latencyMs: number) => Promise<void>;
}
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISALLOWED_REMOTE_FLAGS = new Set(['--base-url', '--url', '--target', '--allow-remote']);
const SYNTHETIC_OWNER_NAME = 'E2E Synthetic Owner';
const TWO_VENDOR_SEATS = [
  { seatId: 'e2e-chair', displayName: 'Synthetic Chair', vendor: 'anthropic', modelId: 'synthetic-chair-1', wakeMode: 'manual', role: 'chair' },
  { seatId: 'e2e-seat-a', displayName: 'Synthetic OpenAI', vendor: 'openai', modelId: 'synthetic-openai-1', wakeMode: 'manual', role: 'proposer' },
  { seatId: 'e2e-seat-b', displayName: 'Synthetic Gemini', vendor: 'google', modelId: 'synthetic-gemini-1', wakeMode: 'manual', role: 'proposer' },
] as const;
export const E2E_USAGE_TEXT = `Usage: npm run smoke:e2e -- [--out-dir <dir>] [--timeout-ms <ms>] [-h|--help]
Synthetic-only authenticated Playwright E2E safety net (always boots ephemeral 127.0.0.1:0 Hub).
  --out-dir <dir>      Capture synthetic-only PNG screenshots on pass/fail
  --timeout-ms <ms>    Per-scenario timeout (default ${DEFAULT_E2E_TIMEOUT_MS}, range ${MIN_E2E_TIMEOUT_MS}..${MAX_E2E_TIMEOUT_MS})`;
export function parseE2eSmokeArgs(argv: readonly string[]): E2eSmokeArgs {
  const args: E2eSmokeArgs = { outDir: null, timeoutMs: DEFAULT_E2E_TIMEOUT_MS, help: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!, eq = token.indexOf('='), flag = eq > 0 ? token.slice(0, eq) : token, inline = eq > 0 ? token.slice(eq + 1) : undefined;
    if (DISALLOWED_REMOTE_FLAGS.has(flag)) throw new Error(`Refusing ${flag}: smoke:e2e only runs against an ephemeral loopback Hub (127.0.0.1:0)`);
    const readVal = (): string => {
      const val = inline !== undefined ? inline : argv[++i];
      if (!val?.trim() || (inline === undefined && (val.startsWith('--') || val === '-h'))) throw new Error(`Missing value for ${flag}`);
      return val.trim();
    };
    if (flag === '-h' || flag === '--help') { if (inline !== undefined) throw new Error(`Flag ${flag} does not accept a value`); args.help = true; }
    else if (flag === '--out-dir') args.outDir = readVal();
    else if (flag === '--timeout-ms') {
      const raw = readVal();
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --timeout-ms value: ${raw}`);
      args.timeoutMs = Math.min(MAX_E2E_TIMEOUT_MS, Math.max(MIN_E2E_TIMEOUT_MS, Number(raw)));
    } else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

export function assertLoopbackOnlyUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('Base URL cannot be empty');
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw new Error('Invalid base URL syntax'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`Unsupported URL protocol "${parsed.protocol}"`);
  if (parsed.username || parsed.password) throw new Error('Base URL must not contain embedded credentials');
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('Base URL must be an origin without path, query, or fragment');
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) throw new Error(`Refusing non-loopback target host "${parsed.hostname.toLowerCase()}": smoke:e2e is strictly loopback-only`);
  return parsed.origin;
}
export function assertE2eWebDistBuilt(repoRoot = REPO_ROOT): void {
  if (!existsSync(join(repoRoot, 'apps', 'web', 'dist', 'index.html'))) throw new Error('Built web bundle not found at apps/web/dist/index.html. Run `npm run build` first.');
}
async function loadHubRuntime(): Promise<{ createHubApp: CreateHubAppFn; MemoryCouncilStore: StoreCtor }> {
  try {
    const [srv, st] = await Promise.all([import('../apps/hub/src/server.js'), import('../apps/hub/src/store.js')]);
    return { createHubApp: srv.createHubApp as CreateHubAppFn, MemoryCouncilStore: st.MemoryCouncilStore as StoreCtor };
  } catch (err) {
    if ((err as { code?: unknown })?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    try {
      const [srv, st] = await Promise.all([import('../apps/hub/dist/server.js'), import('../apps/hub/dist/store.js')]);
      return { createHubApp: srv.createHubApp as CreateHubAppFn, MemoryCouncilStore: st.MemoryCouncilStore as StoreCtor };
    } catch { throw new Error('Built hub bundle not found at apps/hub/dist/server.js. Run `npm run build` first.'); }
  }
}
export async function startEphemeralE2eHub(opts: { requireWebDist?: boolean } = {}): Promise<{ hub: HubLike; baseUrl: string; ownerAdminKey: string }> {
  if (opts.requireWebDist !== false) assertE2eWebDistBuilt(REPO_ROOT);
  const { createHubApp, MemoryCouncilStore } = await loadHubRuntime();
  const store = new MemoryCouncilStore();
  await store.init();
  const ownerAdminKey = randomBytes(24).toString('hex');
  const hub = createHubApp({
    store, ownerAdminKey, masterSecret: '', runnerSecret: randomBytes(16).toString('hex'), publicBaseUrl: 'http://127.0.0.1',
    googleAuth: { clientId: '', clientSecret: '', sessionSecret: randomBytes(24).toString('hex'), userWorkspaces: {}, allowedPublicHosts: [] },
    magicAuth: { resendApiKey: '' },
  });
  await new Promise<void>((res, rej) => { hub.server.once('error', rej); hub.server.listen(0, '127.0.0.1', () => { hub.server.off('error', rej); res(); }); });
  return { hub, baseUrl: `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`, ownerAdminKey };
}
function assertEq<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function runLifecycle(rawBaseUrl: string, ownerKey: string, hooks: LifecycleHooks = {}): Promise<E2eApiLifecycleSummary> {
  const baseUrl = assertLoopbackOnlyUrl(rawBaseUrl);
  let sessionCookie = '';
  const cPath = (cid: string, suffix = '') => `/api/councils/${encodeURIComponent(cid)}${suffix}`;
  const api = async (method: 'GET' | 'POST', path: string, payload?: unknown, extra?: Record<string, string>) => {
    const headers: Record<string, string> = { ...(sessionCookie ? { Cookie: sessionCookie } : {}), ...extra };
    if (payload !== undefined) { headers['Content-Type'] = 'application/json'; headers.Origin = baseUrl; }
    const res = await fetch(`${baseUrl}${path}`, { method, headers, ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}) });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    if (text) { try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { raw: text }; } }
    return { status: res.status, body, res };
  };
  const mcp = async (token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const { status, body } = await api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { Authorization: `Bearer ${token}` });
    if (status !== 200 || body.error) throw new Error(`MCP ${name} failed (HTTP ${status}): ${JSON.stringify(body.error ?? body)}`);
    return JSON.parse(((body.result as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text) ?? '{}') as Record<string, unknown>;
  };
  const createCouncil = async (overrides: Record<string, unknown>, issueTokens = true) => {
    const seats = (overrides.seats as ReadonlyArray<{ seatId: string; vendor: string; modelId: string; wakeMode: string; role: string }>) ?? TWO_VENDOR_SEATS;
    const res = await api('POST', '/api/councils', {
      workspaceId: 'personal', dataClass: 'personal_nonsensitive', mode: 'live', deliberationDepth: 'quick',
      quorumCount: 2, allowPaidCloudSeats: false, budgetCapUsd: 0, chairSeatId: 'e2e-chair', seats, ...overrides,
    });
    assertEq(res.status, 201, `create council ${String(overrides.title ?? '')}`);
    const id = String((res.body.council as { id: string }).id);
    const tokens: Record<string, string> = {};
    if (issueTokens) {
      for (const s of seats) {
        if (s.wakeMode !== 'manual') continue;
        const scopes = s.role === 'chair' ? ['council:read', 'council:chair', 'council:vendor_verified'] : ['council:read', 'council:post', 'council:vendor_verified'];
        const tok = await api('POST', cPath(id, '/tokens'), { seatId: s.seatId, vendor: s.vendor, modelId: s.modelId, scopes });
        assertEq(tok.status, 201, `issue token ${s.seatId}`);
        tokens[s.seatId] = String(tok.body.token ?? '');
      }
    }
    return { id, tokens };
  };
  const twoVendorToDraft = async (
    cid: string, tok: Record<string, string>, gateHint: 'ready_to_accept' | 'needs_evidence',
    p1: [string, string], p2: [string, string], markdown: string, checkUi = false,
  ) => {
    assertEq((await mcp(tok['e2e-seat-a']!, 'council_post', { council_id: cid, expected_brief_revision: 1, kind: 'proposal', summary: p1[0], body: p1[1] })).accepted, true, 'proposal 1');
    assertEq(((await api('GET', cPath(cid))).body.council as { status: string }).status, 'round1_blind', 'sealed after proposal 1');
    if (checkUi) await hooks.assertUi?.('sealed', cid);
    assertEq((await mcp(tok['e2e-seat-b']!, 'council_post', { council_id: cid, expected_brief_revision: 1, kind: 'proposal', summary: p2[0], body: p2[1] })).accepted, true, 'proposal 2');
    assertEq(((await api('GET', cPath(cid))).body.council as { status: string }).status, 'synthesizing', 'auto-unsealed');
    if (checkUi) await hooks.assertUi?.('unsealed', cid);
    const draft = await mcp(tok['e2e-chair']!, 'council_propose_draft', {
      council_id: cid, expected_brief_revision: 1, markdown, what_could_change: 'Updated synthetic evidence.',
      version_note: 'Synthetic Draft v1', gate_outcome_hint: gateHint, open_critique_round: false,
    });
    const hash = String((draft.draft as { draftHash?: string } | undefined)?.draftHash ?? '');
    if (!hash) throw new Error('Draft v1 missing draftHash');
    return hash;
  };
  const runTimed = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now(), limit = hooks.scenarioTimeoutMs;
    const work = (async () => { const v = await fn(); await hooks.onScenarioComplete?.(id, Date.now() - t0); return v; })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return limit
        ? await Promise.race([work, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`Scenario '${id}' timed out after ${limit}ms`)), limit); })])
        : await work;
    } finally { if (timer) clearTimeout(timer); work.catch(() => undefined); }
  };
  // 1. Bootstrap & Auth Sign-In via real POST /api/bootstrap/claim -> HttpOnly ci_session cookie
  await runTimed('bootstrap-auth', async () => {
    const preAuth = await api('GET', '/auth/me');
    assertEq(preAuth.body.authenticated, false, 'pre-bootstrap authenticated');
    assertEq(preAuth.body.needsBootstrap, true, 'pre-bootstrap needsBootstrap');
    if (hooks.bootstrap) sessionCookie = await hooks.bootstrap(baseUrl, ownerKey);
    else {
      const claim = await api('POST', '/api/bootstrap/claim', { bootstrapSecret: ownerKey, email: SYNTHETIC_OWNER_EMAIL, displayName: SYNTHETIC_OWNER_NAME });
      assertEq(claim.status, 200, 'bootstrap claim status');
      const raw = typeof claim.res.headers.getSetCookie === 'function' ? claim.res.headers.getSetCookie() : [claim.res.headers.get('set-cookie') ?? ''];
      const hdr = raw.find((h) => /(?:^|,\s*)ci_session=[^;\s]+/.test(h)) ?? '';
      const pair = hdr.match(/(?:^|,\s*)(ci_session=[^;\s]+)/)?.[1] ?? '';
      if (!pair || !/;\s*httponly\b/i.test(hdr)) throw new Error('Bootstrap claim did not set HttpOnly ci_session cookie');
      sessionCookie = pair;
    }
    const postAuth = await api('GET', '/auth/me');
    assertEq(postAuth.body.authenticated, true, 'post-bootstrap authenticated');
    assertEq((postAuth.body.user as { email?: string } | undefined)?.email, SYNTHETIC_OWNER_EMAIL, 'post-bootstrap email');
  });
  const golden = await runTimed('golden-path', async () => {
    const { id: goldenId, tokens: gTok } = await createCouncil({
      title: 'Synthetic Golden Path Council', problem: 'Choose between Option A and Option B for a synthetic fixture.',
      constraints: ['Zero silent paid spillover', 'Deterministic synthetic fixture'],
    });
    const goldenDraftHash = await twoVendorToDraft(
      goldenId, gTok, 'ready_to_accept', ['Synthetic Proposal Alpha', 'Option A minimizes cold-start latency.'],
      ['Synthetic Proposal Beta', 'Option B simplifies rollback.'], '# Synthetic Decision Brief\n\nAdopt Option A with Option B rollback checkpoints.', true,
    );
    let exportMd: string;
    if (hooks.acceptAndExport) exportMd = await hooks.acceptAndExport(goldenId);
    else {
      assertEq((await api('POST', cPath(goldenId, '/accept'), { draftHash: goldenDraftHash })).status, 200, 'accept draft');
      const exp = await fetch(`${baseUrl}${cPath(goldenId, '/export.md')}`, { headers: { Cookie: sessionCookie } });
      assertEq(exp.status, 200, 'export.md status');
      exportMd = await exp.text();
    }
    const goldenStatus = String(((await api('GET', cPath(goldenId))).body.council as { status: string }).status);
    assertEq(goldenStatus, 'accepted', 'golden accepted status');
    if (!exportMd.includes('Synthetic Golden Path Council') || !exportMd.includes('Adopt Option A')) throw new Error('export.md missing expected content');
    return { goldenId, goldenStatus, goldenDraftHash, exportMarkdownBytes: Buffer.byteLength(exportMd, 'utf8') };
  });
  const ev = await runTimed('evidence-phase-b', async () => {
    const { id: evId, tokens: evTok } = await createCouncil({
      title: 'Synthetic Evidence Phase B Council', problem: 'Evaluate synthetic vendor quote evidence.', constraints: ['Audit all quote line items'],
    });
    await twoVendorToDraft(evId, evTok, 'needs_evidence', ['Vendor X', 'Baseline X'], ['Vendor Y', 'Baseline Y'], '# Pending Evidence Brief\n\nWaiting for quote v2.');
    const up = await api('POST', cPath(evId, '/evidence'), {
      attachments: [{ filename: 'synthetic-quote-v2.md', mimeType: 'text/markdown', contentBase64: Buffer.from('# Quote v2\nUnit price: $100 synthetic.', 'utf8').toString('base64') }],
    });
    assertEq(up.status, 201, 'upload synthetic evidence');
    assertEq(up.body.evidenceRevision, 1, 'evidenceRevision after upload');
    const attId = String(((up.body.added as Array<{ id: string }>)[0]!).id);
    await hooks.assertUi?.('evidence', evId);
    const recon = await api('POST', cPath(evId, '/evidence/reconsider'), { attachmentIds: [attId], note: 'Reconsider with synthetic quote v2.' });
    assertEq(recon.status, 200, 'evidence reconsider');
    assertEq((recon.body.reconsideration as { evidenceRevision?: unknown } | undefined)?.evidenceRevision, 2, 'evidenceRevision after reconsider');
    assertEq((recon.body.council as { status?: unknown } | undefined)?.status, 'critiquing', 'status after reconsider');
    await hooks.assertUi?.('reconsidered', evId);
    const steer = await api('POST', cPath(evId, '/steer'), { message: 'Confirm updated synthetic quote constraints.' });
    assertEq(steer.status, 200, 'steer status');
    assertEq((steer.body.council as { briefRevision?: unknown } | undefined)?.briefRevision, 2, 'briefRevision incremented');
    await hooks.assertUi?.('steered', evId);
    return { evId, evTok, attId, evidenceRevisionAfterReconsider: 2, briefRevisionAfterSteer: 2 };
  });
  const sec = await runTimed('security-and-degraded', async () => {
    const stalePost = await mcp(ev.evTok['e2e-seat-a']!, 'council_post', { council_id: ev.evId, expected_brief_revision: 1, kind: 'proposal', summary: 'Stale', body: 'Obsolete rev 1' });
    const stalePostRejected = stalePost.accepted === false && stalePost.stale === true;
    if (!stalePostRejected) throw new Error(`Expected stale council_post rejection, got ${JSON.stringify(stalePost)}`);
    const staleRecover = await api('POST', cPath(ev.evId, '/recover'), { action: 'retry_assignment', expectedBriefRevision: 1 });
    assertEq(staleRecover.status, 409, 'stale brief_revision CAS HTTP 409');
    assertEq(staleRecover.body.code, 'STALE_BRIEF_REVISION', 'stale brief_revision error code');
    const { id: confidentialCouncilId } = await createCouncil({ title: 'Synthetic Confidential Council', problem: 'Private synthetic topic.', dataClass: 'confidential' }, false);
    const confShare = await api('POST', cPath(confidentialCouncilId, '/share-links'), { mode: 'executive', ttlHours: 24 });
    assertEq(confShare.status, 403, 'confidential share-link refusal 403');
    assertEq(((await api('GET', cPath(confidentialCouncilId, '/share-links'))).body.links as unknown[]).length, 0, 'confidential share links empty');
    await hooks.assertUi?.('confidential', confidentialCouncilId);
    const { id: degradedCouncilId, tokens: degTok } = await createCouncil({
      title: 'Synthetic Runner-Offline Council', problem: 'Verify runner-offline degraded banner.', quorumCount: 1, chairSeatId: 'runner-chair',
      seats: [
        { seatId: 'runner-chair', displayName: 'Local Runner Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'push_runner', role: 'chair' },
        { seatId: 'solo-seat', displayName: 'Solo Proposer', vendor: 'openai', modelId: 'synthetic-openai-1', wakeMode: 'manual', role: 'proposer' },
      ],
    });
    assertEq((await mcp(degTok['solo-seat']!, 'council_post', { council_id: degradedCouncilId, expected_brief_revision: 1, kind: 'proposal', summary: 'Solo synthetic proposal', body: 'Awaiting offline runner Chair.' })).accepted, true, 'solo proposal accepted');
    const degRes = await api('GET', cPath(degradedCouncilId));
    const degStatus = String((degRes.body.council as { status?: string } | undefined)?.status ?? '');
    if (degStatus !== 'synthesizing' && degStatus !== 'degraded') throw new Error(`Expected synthesizing/degraded status, got ${degStatus}`);
    const degradedBlockerCode = String((degRes.body.diagnostics as { blockerCode?: string } | undefined)?.blockerCode ?? '');
    assertEq(degradedBlockerCode, 'RUNNER_OFFLINE', 'runner-offline blockerCode');
    await hooks.assertUi?.('degraded', degradedCouncilId);
    return { stalePostRejected, staleRecoverStatus: staleRecover.status, confidentialCouncilId, confidentialShareStatus: confShare.status, degradedCouncilId, degradedBlockerCode };
  });
  return {
    bootstrapEmail: SYNTHETIC_OWNER_EMAIL, goldenCouncilId: golden.goldenId, goldenStatus: golden.goldenStatus, goldenDraftHash: golden.goldenDraftHash,
    exportMarkdownBytes: golden.exportMarkdownBytes, evidenceCouncilId: ev.evId, evidenceAttachmentId: ev.attId,
    evidenceRevisionAfterReconsider: ev.evidenceRevisionAfterReconsider, briefRevisionAfterSteer: ev.briefRevisionAfterSteer, ...sec,
  };
}
export const runAuthenticatedApiLifecycle = (baseUrl: string, ownerKey: string) => runLifecycle(baseUrl, ownerKey);
interface PwLoc { first(): PwLoc; waitFor(o: { state: 'visible' }): Promise<void>; fill(v: string): Promise<void>; click(): Promise<void>; isDisabled(): Promise<boolean> }
interface PwPage {
  setDefaultTimeout(ms: number): void; locator(s: string): PwLoc; getByRole(r: string, o: { name: string | RegExp }): PwLoc; getByText(t: string | RegExp): PwLoc;
  on(ev: 'pageerror', cb: (err: Error) => void): void; on(ev: 'response', cb: (res: { url(): string; status(): number }) => void): void;
  goto(url: string, o: { waitUntil: 'domcontentloaded' }): Promise<unknown>; evaluate<T, A = void>(fn: (arg: A) => T | Promise<T>, arg?: A): Promise<T>; screenshot(o: { path: string; fullPage: boolean }): Promise<Buffer>;
}
interface PwCtx {
  route(p: string, h: (r: { request(): { url(): string; isNavigationRequest(): boolean }; fetch(o: { maxRedirects: number; timeout?: number }): Promise<{ status(): number }>; fulfill(o: { response: { status(): number } }): Promise<void>; continue(): Promise<void>; abort(code?: string): Promise<void> }) => Promise<void> | void): Promise<void>;
  cookies(u?: string | string[]): Promise<Array<{ name: string; value: string; httpOnly: boolean }>>; newPage(): Promise<PwPage>; close(): Promise<void>;
}
interface PwBrowser { newContext(o: { viewport: { width: number; height: number } }): Promise<PwCtx>; close(): Promise<void> }
export async function runE2eSmoke(argv: readonly string[]): Promise<number> {
  const args = parseE2eSmokeArgs(argv);
  if (args.help) { console.log(E2E_USAGE_TEXT); return 0; }
  assertE2eWebDistBuilt(REPO_ROOT);
  const outDir = args.outDir ? resolve(args.outDir) : null;
  let chromium: { launch(o: { headless: boolean }): Promise<PwBrowser> };
  try {
    const mod = (await import('playwright')) as { chromium?: typeof chromium; default?: { chromium?: typeof chromium } };
    chromium = (mod.chromium ?? mod.default?.chromium)!;
    if (!chromium) throw new Error('missing');
  } catch { throw new Error('Playwright is not installed locally. Install with: npm install --no-save playwright && npx playwright install chromium'); }

  let hub: HubLike | null = null, browser: PwBrowser | null = null, context: PwCtx | null = null, page: PwPage | null = null, started = Date.now();
  const results: E2eScenarioResult[] = [], pageErrors: string[] = [], serverErrors: string[] = [], blockedNavs: string[] = [];
  const shot = async (id: string) => {
    if (!outDir || !page) return null;
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, `${basename(id).replace(/[^a-z0-9_-]/gi, '-')}.png`);
    await page.screenshot({ path: file, fullPage: true });
    return file;
  };
  try {
    const booted = await startEphemeralE2eHub({ requireWebDist: true });
    hub = booted.hub;
    const baseUrl = assertLoopbackOnlyUrl(booted.baseUrl), expectedOrigin = new URL(baseUrl).origin;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.route('**/*', async (route) => {
      const req = route.request(), isNav = req.isNavigationRequest();
      const ok = isAllowedSmokeRequestUrl(req.url(), false, isNav, expectedOrigin) && (!/^https?:/i.test(req.url()) || new URL(req.url()).origin === expectedOrigin);
      if (!ok) { if (isNav) blockedNavs.push(redactUrlForLog(req.url())); await route.abort('blockedbyclient'); return; }
      if (!isNav || !/^https?:/i.test(req.url())) { await route.continue(); return; }
      try {
        const res = await route.fetch({ maxRedirects: 0, timeout: args.timeoutMs });
        if (res.status() >= 300 && res.status() < 400) { blockedNavs.push(`HTTP ${res.status()} redirect`); await route.abort('blockedbyclient'); return; }
        await route.fulfill({ response: res });
      } catch { await route.abort('failed'); }
    });
    page = await context.newPage();
    page.setDefaultTimeout(args.timeoutMs);
    page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
    page.on('response', (res) => { if (res.status() >= 500) serverErrors.push(`${res.status()} ${redactUrlForLog(res.url())}`); });
    const vis = (loc: PwLoc) => loc.first().waitFor({ state: 'visible' });
    const open = (cid: string) => page!.goto(`${baseUrl}/?council=${encodeURIComponent(cid)}`, { waitUntil: 'domcontentloaded' });
    const openAndSee = async (cid: string, ...texts: Array<string | RegExp>) => { await open(cid); for (const t of texts) await vis(page!.getByText(t)); };
    const summary = await runLifecycle(baseUrl, booted.ownerAdminKey, {
      scenarioTimeoutMs: args.timeoutMs,
      bootstrap: async (url, key) => {
        await page!.goto(`${url}/`, { waitUntil: 'domcontentloaded' });
        await vis(page!.getByText(/Claim Hub Ownership/i));
        await page!.locator('input[type="password"]').first().fill(key);
        await page!.locator('input[type="email"]').first().fill(SYNTHETIC_OWNER_EMAIL);
        await page!.locator('input[type="text"]').first().fill(SYNTHETIC_OWNER_NAME);
        await page!.getByRole('button', { name: /Claim Hub Ownership/i }).first().click();
        await vis(page!.locator('.studio-shell'));
        const cookie = (await context!.cookies(url)).find((c) => c.name === 'ci_session');
        if (!cookie || !cookie.httpOnly) throw new Error('Missing HttpOnly ci_session cookie after browser bootstrap');
        return `ci_session=${cookie.value}`;
      },
      acceptAndExport: async (cid) => {
        await openAndSee(cid, 'Adopt Option A with Option B rollback checkpoints.');
        await page!.getByRole('button', { name: /Accept v1/i }).first().click();
        await vis(page!.getByRole('button', { name: /^Accepted$/i }));
        return await page!.evaluate(async (id: string) => {
          const r = await fetch(`/api/councils/${encodeURIComponent(id)}/export.md`, { credentials: 'include' });
          if (!r.ok) throw new Error(`export.md HTTP ${r.status}`);
          return await r.text();
        }, cid);
      },
      assertUi: async (step, cid) => {
        if (step === 'sealed') return openAndSee(cid, 'Blind Round 1', /Sealed/);
        if (step === 'evidence') return openAndSee(cid, 'synthetic-quote-v2.md');
        if (step === 'reconsidered') return openAndSee(cid, 'Peer Critique');
        if (step === 'steered') return openAndSee(cid, /Brief Rev 2/i);
        if (step === 'degraded') return openAndSee(cid, 'Chair / Quorum Action Needed', 'RUNNER_OFFLINE');
        await open(cid);
        if (step === 'unsealed') {
          await page!.getByRole('button', { name: /Blind Proposals \(2\)/i }).first().click();
          await vis(page!.getByText('Synthetic Proposal Alpha'));
          await vis(page!.getByText('Synthetic Proposal Beta'));
        } else {
          await page!.getByRole('button', { name: /^Export$/i }).first().click();
          if (!(await page!.getByRole('menuitem', { name: /Share Read-Only Link/i }).first().isDisabled())) throw new Error('Expected confidential share link disabled');
        }
      },
      onScenarioComplete: async (id, latencyMs) => {
        if (blockedNavs.length) throw new Error(`Blocked disallowed navigation: ${blockedNavs[0]}`);
        if (pageErrors.length) throw new Error(`Page errors: ${pageErrors.slice(0, 2).join('; ')}`);
        if (serverErrors.length) throw new Error(`HTTP 5xx responses: ${serverErrors.slice(0, 2).join('; ')}`);
        results.push({ id, ok: true, latencyMs, detail: 'ok', screenshotPath: await shot(id) });
      },
    });
    console.log(JSON.stringify({ ok: true, baseUrl: redactUrlForLog(baseUrl), scenarios: results, summary, outDir }));
    return 0;
  } catch (err) {
    results.push({ id: 'failure', ok: false, latencyMs: Date.now() - started, detail: err instanceof Error ? err.message : String(err), screenshotPath: await shot('e2e-fail').catch(() => null) });
    console.error(JSON.stringify({ ok: false, scenarios: results, error: err instanceof Error ? err.message : String(err) }));
    return 1;
  } finally {
    await context?.close().catch(() => undefined); await browser?.close().catch(() => undefined); await hub?.close().catch(() => undefined);
  }
}
const isMain = () => Boolean(process.argv[1]) && (() => {
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]!)); }
  catch { return fileURLToPath(import.meta.url) === resolve(process.argv[1]!); }
})();
if (isMain()) runE2eSmoke(process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
