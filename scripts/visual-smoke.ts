import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createHubApp, type HubInstance } from '../apps/hub/src/server.js';
import { MemoryCouncilStore } from '../apps/hub/src/store.js';

export type SmokeViewportName = 'desktop' | 'mobile';
export interface SmokeViewport { width: number; height: number }

export const SMOKE_VIEWPORTS: Record<SmokeViewportName, SmokeViewport> = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};

export interface VisualSmokeCheckSpec {
  id: 'landing' | 'demo' | 'privacy' | 'terms';
  path: string;
  viewports: readonly SmokeViewportName[];
  captureScreenshot: boolean;
  waitForApiPaths?: readonly string[];
  requiredSelectors: readonly string[];
  requiredBrandText?: string;
  requiredHeadingPattern?: RegExp;
  forbiddenText?: readonly string[];
}

export const CORE_CONSUMER_CHECKS: readonly VisualSmokeCheckSpec[] = [
  { id: 'landing', path: '/', viewports: ['desktop', 'mobile'], captureScreenshot: true, waitForApiPaths: ['/auth/me', '/api/capabilities'], requiredSelectors: ['.brand-mark', 'h1', 'textarea'], requiredBrandText: 'Council It' },
  {
    id: 'demo', path: '/demo', viewports: ['desktop', 'mobile'], captureScreenshot: true,
    waitForApiPaths: ['/api/demo/councils'], requiredSelectors: ['.brand-mark', 'main', 'main h1, main h2'],
    requiredBrandText: 'Council It', forbiddenText: ['Unable to load interactive demo.', 'Loading Council It Interactive Demo...'],
  },
  { id: 'privacy', path: '/privacy', viewports: ['desktop'], captureScreenshot: false, requiredSelectors: ['main', 'h1'], requiredHeadingPattern: /Privacy Policy/i },
  { id: 'terms', path: '/terms', viewports: ['desktop'], captureScreenshot: false, requiredSelectors: ['main', 'h1'], requiredHeadingPattern: /Terms of Service/i },
];

export const DEFAULT_TIMEOUT_MS = 15_000;
export const MIN_TIMEOUT_MS = 2_000;
export const MAX_TIMEOUT_MS = 60_000;

export interface VisualSmokeArgs {
  baseUrl: string | null; outDir: string | null; allowRemote: boolean;
  mobileOnly: boolean; desktopOnly: boolean; timeoutMs: number; help: boolean;
}

export interface VisualSmokeResult {
  checkId: VisualSmokeCheckSpec['id']; viewport: SmokeViewportName; path: string; ok: boolean;
  status: number | null; overflowPx: number; latencyMs: number; screenshotPath: string | null; detail: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const USAGE_TEXT = `Usage: npm run smoke:visual -- [options]
Headless Playwright visual smoke check for Council It (omit --base-url for ephemeral local Hub).

Options:
  --base-url <url>     Target Hub URL (loopback only unless --allow-remote)
  --out-dir <dir>      Capture PNG screenshots (landing/demo desktop & mobile)
  --allow-remote       Allow non-loopback URLs with --base-url
  --desktop-only       Run desktop (1440x900) checks only
  --mobile-only        Run mobile (390x844) checks only
  --timeout-ms <ms>    Per-check timeout (default ${DEFAULT_TIMEOUT_MS}, range ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS})
  -h, --help           Show this help message`;

export function parseVisualSmokeArgs(argv: readonly string[]): VisualSmokeArgs {
  const args: VisualSmokeArgs = { baseUrl: null, outDir: null, allowRemote: false, mobileOnly: false, desktopOnly: false, timeoutMs: DEFAULT_TIMEOUT_MS, help: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eq = token.indexOf('=');
    const flag = eq > 0 ? token.slice(0, eq) : token;
    const inline = eq > 0 ? token.slice(eq + 1) : undefined;
    const noVal = () => { if (inline !== undefined) throw new Error(`Flag ${flag} does not accept a value`); };
    const readVal = (): string => {
      const val = inline !== undefined ? inline : argv[++i];
      if (!val || !val.trim() || (inline === undefined && (val.startsWith('--') || val === '-h'))) throw new Error(`Missing value for ${flag}`);
      return val.trim();
    };
    if (flag === '-h' || flag === '--help') { noVal(); args.help = true; }
    else if (flag === '--allow-remote') { noVal(); args.allowRemote = true; }
    else if (flag === '--mobile-only') { noVal(); args.mobileOnly = true; }
    else if (flag === '--desktop-only') { noVal(); args.desktopOnly = true; }
    else if (flag === '--base-url') { args.baseUrl = readVal(); }
    else if (flag === '--out-dir') { args.outDir = readVal(); }
    else if (flag === '--timeout-ms') {
      const raw = readVal();
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --timeout-ms value: ${raw}`);
      args.timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Number(raw)));
    } else throw new Error(`Unknown argument: ${token}`);
  }
  if (args.mobileOnly && args.desktopOnly) throw new Error('Cannot combine --mobile-only and --desktop-only');
  return args;
}

export function redactUrlForLog(rawUrl: string): string {
  try { const u = new URL(rawUrl); return `${u.protocol}//${u.host}`; } catch { return '[invalid-url]'; }
}

const SMOKE_API_SCHEMAS: Record<string, z.ZodTypeAny> = {
  '/auth/me': z.object({ authenticated: z.literal(false), needsBootstrap: z.literal(false), user: z.null() }),
  '/api/capabilities': z.object({ needsBootstrap: z.literal(false), googleSignInEnabled: z.boolean(), magicLinkEnabled: z.boolean() }),
  '/api/demo/councils': z.object({
    councils: z.array(z.object({
      id: z.string().min(1), title: z.string().min(1), status: z.string().min(1),
      drafts: z.array(z.object({ version: z.number().int().min(1), markdown: z.string().min(1) })).min(1),
    })).min(1),
    leaderboard: z.array(z.object({
      seatId: z.string().min(1), vendor: z.string().min(1), modelId: z.string().min(1),
      councilsParticipated: z.number().finite().min(0), blindWins: z.number().finite().min(0), totalCostUsd: z.number().finite().min(0),
    })).min(1),
    roiSummary: z.object({
      totalCouncils: z.number().int().min(1), acceptedCouncils: z.number().int().min(0),
      critiquedCouncils: z.number().int().min(0), totalSpendUsd: z.number().finite().min(0),
      retro: z.object({ totalRated: z.number().int().min(0), heldUp: z.number().int().min(0), mixed: z.number().int().min(0), reversed: z.number().int().min(0) }),
    }),
  }),
};

export function isValidSmokeApiPayload(apiPath: string, payload: unknown): boolean {
  const schema = SMOKE_API_SCHEMAS[apiPath];
  return schema ? schema.safeParse(payload).success : false;
}

export function assertSafeSmokeBaseUrl(rawUrl: string, allowRemote = false): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('Base URL cannot be empty');
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw new Error('Invalid base URL syntax'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`Unsupported URL protocol "${parsed.protocol}"; expected http: or https:`);
  if (parsed.username || parsed.password) throw new Error('Base URL must not contain embedded credentials');
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('Base URL must be an origin without path, query, or fragment');
  const host = parsed.hostname.toLowerCase();
  if (!allowRemote && !LOOPBACK_HOSTS.has(host)) throw new Error(`Refusing non-loopback host "${host}" without --allow-remote`);
  return parsed.origin;
}

export function isAllowedSmokeRequestUrl(rawUrl: string, allowRemote: boolean, isNavigation: boolean, expectedOrigin?: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (parsed.username || parsed.password) return false;
      if (isNavigation && expectedOrigin && parsed.origin !== expectedOrigin) return false;
      return allowRemote || LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    }
    return !isNavigation && (parsed.protocol === 'data:' || parsed.protocol === 'blob:');
  } catch {
    return false;
  }
}

export function sanitizeScreenshotFilename(checkId: string, viewport: SmokeViewportName): string {
  const cleanId = basename(checkId).replace(/[^a-z0-9_-]/gi, '-').toLowerCase() || 'check';
  return `${cleanId}-${viewport}.png`;
}

export function selectCheckTargets(args: Pick<VisualSmokeArgs, 'desktopOnly' | 'mobileOnly'>) {
  return CORE_CONSUMER_CHECKS.flatMap((spec) =>
    spec.viewports
      .filter((vp) => (!args.desktopOnly || vp === 'desktop') && (!args.mobileOnly || vp === 'mobile'))
      .map((viewport) => ({ spec, viewport })),
  );
}

export function assertWebDistBuilt(repoRoot = REPO_ROOT): void {
  if (!existsSync(join(repoRoot, 'apps', 'web', 'dist', 'index.html'))) {
    throw new Error('Built web bundle not found at apps/web/dist/index.html. Run `npm run build` first.');
  }
}

export async function startEphemeralHub(opts: { requireWebDist?: boolean } = {}): Promise<{ hub: HubInstance; baseUrl: string }> {
  if (opts.requireWebDist !== false) assertWebDistBuilt(REPO_ROOT);
  const store = new MemoryCouncilStore();
  await store.init();
  await store.completeBootstrapOnce({ ownerEmail: 'smoke-owner@example.com', ownerName: 'Smoke Owner' });
  const hub = createHubApp({ store, ownerAdminKey: randomBytes(24).toString('hex'), publicBaseUrl: 'http://127.0.0.1' });
  await new Promise<void>((res, rej) => {
    hub.server.once('error', rej);
    hub.server.listen(0, '127.0.0.1', () => { hub.server.off('error', rej); res(); });
  });
  return { hub, baseUrl: `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}` };
}

interface PwResp { url(): string; status(): number; headers(): Record<string, string>; json(): Promise<unknown> }
interface PwFetchResp { status(): number }
interface PwRoute {
  request(): { url(): string; isNavigationRequest(): boolean };
  fetch(opts: { maxRedirects: number; timeout?: number }): Promise<PwFetchResp>;
  fulfill(opts: { response: PwFetchResp }): Promise<void>; continue(): Promise<void>; abort(code?: string): Promise<void>;
}
interface PwLocator { first(): PwLocator; waitFor(opts: { state: 'visible'; timeout: number }): Promise<void>; textContent(opts?: { timeout: number }): Promise<string | null> }
interface PwPage {
  url(): string; locator(selector: string): PwLocator; evaluate<T>(fn: () => T): Promise<T>;
  on(event: 'pageerror', cb: (err: Error) => void): void; on(event: 'response', cb: (res: PwResp) => void): void;
  goto(url: string, opts: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<PwResp | null>;
  waitForResponse(pred: (res: PwResp) => boolean, opts: { timeout: number }): Promise<PwResp>;
  screenshot(opts: { path: string; fullPage: boolean; timeout: number }): Promise<Buffer>;
}
interface PwContext { route(pattern: string, handler: (route: PwRoute) => Promise<void> | void): Promise<void>; newPage(): Promise<PwPage>; close(): Promise<void> }
interface PwBrowser { newContext(opts: { viewport: SmokeViewport }): Promise<PwContext>; close(): Promise<void> }

async function loadPlaywright(): Promise<{ chromium: { launch(opts: { headless: boolean }): Promise<PwBrowser> } }> {
  const pwModule = 'playwright';
  try {
    const mod = (await import(pwModule)) as { chromium?: { launch(o: { headless: boolean }): Promise<PwBrowser> }; default?: { chromium?: { launch(o: { headless: boolean }): Promise<PwBrowser> } } };
    const chromium = mod.chromium ?? mod.default?.chromium;
    if (!chromium) throw new Error('chromium launcher missing');
    return { chromium };
  } catch {
    throw new Error('Playwright is not installed locally. Install with: npm install --no-save playwright && npx playwright install chromium');
  }
}

async function runSingleCheck(
  browser: PwBrowser, baseUrl: string, spec: VisualSmokeCheckSpec, viewport: SmokeViewportName, timeoutMs: number, outDir: string | null, allowRemote: boolean,
): Promise<VisualSmokeResult> {
  const started = Date.now(), deadline = started + timeoutMs;
  const remainingMs = (): number => { const left = deadline - Date.now(); if (left <= 0) throw new Error(`Check timed out after ${timeoutMs}ms`); return left; };
  let context: PwContext | null = null, timer: ReturnType<typeof setTimeout> | undefined;
  let status: number | null = null, overflowPx = 0, screenshotPath: string | null = null;

  const work = (async (): Promise<VisualSmokeResult> => {
    const expectedOrigin = new URL(baseUrl).origin;
    context = await browser.newContext({ viewport: SMOKE_VIEWPORTS[viewport] });
    const pageErrors: string[] = [], serverErrors: string[] = [], blockedNavs: string[] = [];
    await context.route('**/*', async (route) => {
      const req = route.request(), isNav = req.isNavigationRequest();
      if (!isAllowedSmokeRequestUrl(req.url(), allowRemote, isNav, expectedOrigin)) {
        if (isNav) blockedNavs.push(redactUrlForLog(req.url()));
        await route.abort('blockedbyclient'); return;
      }
      if (!/^https?:/i.test(req.url()) || (allowRemote && !isNav)) { await route.continue(); return; }
      try {
        const res = await route.fetch({ maxRedirects: 0, timeout: Math.max(1, deadline - Date.now()) });
        if (res.status() >= 300 && res.status() < 400) {
          if (isNav) blockedNavs.push(`HTTP ${res.status()} redirect`);
          await route.abort('blockedbyclient'); return;
        }
        await route.fulfill({ response: res });
      } catch { await route.abort('failed'); }
    });
    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
    page.on('response', (res) => { if (res.status() >= 500) serverErrors.push(`${res.status()} ${redactUrlForLog(res.url())}`); });
    const assertNoRuntimeErrors = () => {
      if (blockedNavs.length > 0) throw new Error(`Blocked disallowed navigation: ${blockedNavs[0]}`);
      if (pageErrors.length > 0) throw new Error(`Page errors: ${pageErrors.slice(0, 2).join('; ')}`);
      if (serverErrors.length > 0) throw new Error(`HTTP 5xx responses: ${serverErrors.slice(0, 2).join('; ')}`);
    };

    const apiErrors: unknown[] = [];
    const apiPromises = (spec.waitForApiPaths ?? []).map((p) => {
      const expectedPath = new URL(p, `${baseUrl}/`).pathname;
      return page.waitForResponse((r) => {
        try { const u = new URL(r.url()); return u.origin === expectedOrigin && u.pathname === expectedPath; } catch { return false; }
      }, { timeout: remainingMs() }).then(async (res) => {
        if (res.status() !== 200) throw new Error(`API ${p} returned HTTP ${res.status()}`);
        const ct = (res.headers()['content-type'] ?? '').toLowerCase();
        if (!ct.includes('application/json')) throw new Error(`API ${p} returned non-JSON content-type`);
        const body = await res.json();
        if (!isValidSmokeApiPayload(p, body)) throw new Error(`API ${p} returned malformed JSON payload`);
      }).catch((err) => { apiErrors.push(err); return null; });
    });

    const response = await page.goto(`${baseUrl}${spec.path}`, { waitUntil: 'domcontentloaded', timeout: remainingMs() });
    const finalUrl = new URL(page.url());
    if (finalUrl.origin !== expectedOrigin || finalUrl.pathname !== spec.path) {
      throw new Error(`Unexpected redirect to ${redactUrlForLog(page.url())}`);
    }
    status = response?.status() ?? null;
    if (status === null || status >= 400) throw new Error(`Expected HTTP 2xx/3xx, got ${status ?? 'no response'}`);
    if (apiPromises.length > 0) { await Promise.all(apiPromises); if (apiErrors.length > 0) throw apiErrors[0]; }

    for (const selector of spec.requiredSelectors) {
      await page.locator(selector).first().waitFor({ state: 'visible', timeout: remainingMs() });
    }
    if (spec.requiredBrandText) {
      const brand = (await page.locator('.brand-mark').first().textContent({ timeout: remainingMs() }))?.trim() ?? '';
      if (!brand.includes(spec.requiredBrandText)) throw new Error(`Missing brand text "${spec.requiredBrandText}"`);
    }
    const heading = (await page.locator(spec.id === 'demo' ? 'main h1, main h2' : 'h1').first().textContent({ timeout: remainingMs() }))?.trim() ?? '';
    if (!heading) throw new Error('Expected non-empty visible heading');
    if (spec.requiredHeadingPattern && !spec.requiredHeadingPattern.test(heading)) throw new Error(`Heading "${heading}" did not match ${spec.requiredHeadingPattern}`);
    if (spec.forbiddenText?.length) {
      const bodyText = await page.evaluate(() => document.body.innerText ?? '');
      for (const bad of spec.forbiddenText) if (bodyText.includes(bad)) throw new Error(`Unexpected text on page: "${bad}"`);
    }
    if (spec.id === 'demo') {
      const mainText = (await page.locator('main').first().textContent({ timeout: remainingMs() }))?.trim() ?? '';
      if (mainText.length < 40) throw new Error('Expected rendered demo decision brief content inside <main>');
    }
    overflowPx = await page.evaluate(() => {
      const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const mainEl = document.querySelector('main');
      const mainOverflow = mainEl ? mainEl.scrollWidth - mainEl.clientWidth : 0;
      return Math.max(0, Math.round(Math.max(docOverflow, mainOverflow)));
    });
    if (overflowPx > 2) throw new Error(`Horizontal overflow detected (+${overflowPx}px)`);
    assertNoRuntimeErrors();

    if (outDir && spec.captureScreenshot) {
      mkdirSync(outDir, { recursive: true });
      screenshotPath = join(outDir, sanitizeScreenshotFilename(spec.id, viewport));
      await page.screenshot({ path: screenshotPath, fullPage: true, timeout: remainingMs() });
      assertNoRuntimeErrors();
    }
    return { checkId: spec.id, viewport, path: spec.path, ok: true, status, overflowPx, latencyMs: Date.now() - started, screenshotPath, detail: 'ok' };
  })();
  work.catch(() => undefined);

  try {
    const timeoutGuard = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error(`Check timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    return await Promise.race([work, timeoutGuard]);
  } catch (err) {
    return { checkId: spec.id, viewport, path: spec.path, ok: false, status, overflowPx, latencyMs: Date.now() - started, screenshotPath, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
    await (context as PwContext | null)?.close().catch(() => undefined);
  }
}

function formatSummaryTable(results: readonly VisualSmokeResult[]): string {
  const rows = [
    ['CHECK', 'VIEWPORT', 'PATH', 'STATUS', 'HTTP', 'OVERFLOW', 'LATENCY', 'DETAIL'],
    ...results.map((r) => [r.checkId, r.viewport, r.path, r.ok ? 'PASS' : 'FAIL', r.status === null ? '-' : String(r.status), `${r.overflowPx}px`, `${r.latencyMs}ms`, r.detail]),
  ];
  const widths = rows[0].map((_, idx) => Math.max(...rows.map((row) => row[idx].length)));
  return rows.map((row) => row.map((cell, idx) => cell.padEnd(widths[idx])).join('  ')).join('\n');
}

export async function runVisualSmoke(argv: readonly string[]): Promise<number> {
  const args = parseVisualSmokeArgs(argv);
  if (args.help) { console.log(USAGE_TEXT); return 0; }
  let baseUrl = args.baseUrl ? assertSafeSmokeBaseUrl(args.baseUrl, args.allowRemote) : null;
  if (!baseUrl) assertWebDistBuilt(REPO_ROOT);
  const targets = selectCheckTargets(args);
  const outDir = args.outDir ? resolve(args.outDir) : null;
  const pw = await loadPlaywright();

  let ephemeralHub: HubInstance | null = null, browser: PwBrowser | null = null;
  try {
    if (!baseUrl) { const booted = await startEphemeralHub(); ephemeralHub = booted.hub; baseUrl = booted.baseUrl; }
    browser = await pw.chromium.launch({ headless: true });
    const results: VisualSmokeResult[] = [];
    for (const { spec, viewport } of targets) results.push(await runSingleCheck(browser, baseUrl, spec, viewport, args.timeoutMs, outDir, args.allowRemote));
    console.log(formatSummaryTable(results));
    const passed = results.filter((r) => r.ok).length;
    console.log(JSON.stringify({ baseUrl: redactUrlForLog(baseUrl), passed, failed: results.length - passed, total: results.length, outDir }));
    return passed === results.length ? 0 : 1;
  } finally {
    await browser?.close().catch(() => undefined);
    await ephemeralHub?.close().catch(() => undefined);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry)); }
  catch { return fileURLToPath(import.meta.url) === resolve(entry); }
}

if (isMainModule()) {
  runVisualSmoke(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => { console.error(`Visual smoke check failed: ${err instanceof Error ? err.message : String(err)}`); process.exit(1); });
}
