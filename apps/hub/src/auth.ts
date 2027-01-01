import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { type WorkspaceId, WorkspaceIdSchema } from '@councilit/shared';
import type { CookieSessionAuthMethod, CouncilStore, OAuthClientRecord, SeatTokenRecord, UserSessionRecord } from './store.js';

import { DEFAULT_INVITE_CREDIT_CAP_USD, DEFAULT_INVITE_MAX_COUNCILS, DEFAULT_INVITE_PER_COUNCIL_CAP_USD, isValidInviteCodeFormat } from './routes/invites.js';

export type SignupMode = 'invite_only' | 'open_beta' | 'allowlist';

export interface AuthContext {
  tokenId?: string | null;
  assignmentId?: string | null;
  seatId: string;
  vendor: string;
  modelId: string;
  workspaceId: WorkspaceId;
  councilId: string | null; // non-null => strictly locked to one room
  scopes: string[];
  isOwner: boolean;
  isGlobalAdmin: boolean;
}

export interface WarRoomUser {
  actorId: string;
  email: string;
  name: string;
  picture: string | null;
  allowedWorkspaces: WorkspaceId[];
  finalizeWorkspaces: WorkspaceId[];
  isAdmin: boolean;
  authMethod: CookieSessionAuthMethod | 'owner_key' | 'dev_open';
  sessionId?: string;
  sessionExpiresAt?: string;
}

export function isCookieSessionAuth(method: WarRoomUser['authMethod']): boolean {
  return method === 'google' || method === 'magic_link' || method === 'bootstrap';
}

export type UserWorkspaceGrantInput =
  | WorkspaceId[]
  | { workspaces: WorkspaceId[]; finalizeWorkspaces?: WorkspaceId[]; isAdmin?: boolean };

export interface GoogleAuthOptions {
  clientId?: string;
  clientSecret?: string;
  sessionSecret?: string;
  sessionVerifySecrets?: string[];
  ownerAdminKeys?: string[];
  sessionCookieDomain?: string;
  userWorkspaces?: Record<string, UserWorkspaceGrantInput>;
  allowedPublicHosts?: string[];
  signupMode?: SignupMode;
  fetchImpl?: typeof fetch;
  onSessionRevoked?: (sessionId: string) => void;
}

const VALID_VENDORS = ['anthropic', 'openai', 'google', 'cognition', 'xai', 'meta', 'ollama', 'custom'] as const;
const normalizeWorkspaces = (list: unknown[]): WorkspaceId[] => {
  const out: WorkspaceId[] = [];
  for (const item of list) {
    const parsed = WorkspaceIdSchema.safeParse(item);
    if (parsed.success && !out.includes(parsed.data)) out.push(parsed.data);
  }
  return out;
};
const SESSION_COOKIE = 'ci_session';
const OAUTH_STATE_COOKIE = 'ci_google_state';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GOOGLE_FETCH_TIMEOUT_MS = 15_000;

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

interface EnvUserWorkspaceGrant {
  workspaces: WorkspaceId[];
  finalizeWorkspaces: WorkspaceId[];
  isAdmin: boolean;
}

function buildUserWorkspaceMap(options?: GoogleAuthOptions): Record<string, EnvUserWorkspaceGrant> {
  const map: Record<string, EnvUserWorkspaceGrant> = {};
  const envOwnerEmails = new Set(
    (process.env.COUNCIL_OWNER_EMAILS ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
  const applyEntries = (src: Record<string, unknown>, ownerEmailSet: Set<string>) => {
    for (const [email, rawEntry] of Object.entries(src)) {
      const normEmail = email.trim().toLowerCase();
      if (!normEmail) continue;
      let rawWs: unknown[] | null = null;
      let rawFinalize: unknown[] | null = null;
      let explicitAdmin: boolean | undefined;
      if (Array.isArray(rawEntry)) {
        rawWs = rawEntry;
      } else if (rawEntry && typeof rawEntry === 'object' && Array.isArray((rawEntry as { workspaces?: unknown }).workspaces)) {
        const obj = rawEntry as { workspaces: unknown[]; finalizeWorkspaces?: unknown; isAdmin?: unknown };
        rawWs = obj.workspaces;
        if (Array.isArray(obj.finalizeWorkspaces)) rawFinalize = obj.finalizeWorkspaces;
        if (typeof obj.isAdmin === 'boolean') explicitAdmin = obj.isAdmin;
      }
      if (!rawWs) continue;
      const valid = normalizeWorkspaces(rawWs);
      if (valid.length > 0) {
        const isAdmin = explicitAdmin ?? ownerEmailSet.has(normEmail);
        const finalizeWorkspaces = isAdmin
          ? []
          : normalizeWorkspaces(rawFinalize ?? []).filter((w) => valid.includes(w));
        map[normEmail] = { workspaces: valid, finalizeWorkspaces, isAdmin };
      } else {
        delete map[normEmail];
      }
    }
  };

  if (options?.userWorkspaces) {
    applyEntries(options.userWorkspaces, new Set());
    return map;
  }
  if (process.env.COUNCIL_USER_WORKSPACES !== undefined && process.env.COUNCIL_USER_WORKSPACES.trim() !== '') {
    try {
      const parsed = JSON.parse(process.env.COUNCIL_USER_WORKSPACES) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        applyEntries(parsed as Record<string, unknown>, envOwnerEmails);
      }
    } catch {
      // Fail closed on malformed COUNCIL_USER_WORKSPACES.
      return {};
    }
    return map;
  }

  // Fail closed when unconfigured: require explicit COUNCIL_OWNER_EMAILS or COUNCIL_USER_WORKSPACES.
  const defaultOwnerWs = normalizeWorkspaces((process.env.COUNCIL_DEFAULT_WORKSPACES ?? 'personal').split(','));
  const ownerWs: WorkspaceId[] = defaultOwnerWs.includes('personal') ? defaultOwnerWs : ['personal', ...defaultOwnerWs];
  for (const email of envOwnerEmails) {
    map[email] = { workspaces: [...ownerWs], finalizeWorkspaces: [], isAdmin: true };
  }
  return map;
}

function isLocalhostHost(host: string): boolean {
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host.trim());
}

function buildAllowedPublicHosts(publicBaseUrl: string, explicit?: string[]): Set<string> {
  const hosts = new Set<string>(['councilit.ai', 'councilit.com']);
  try {
    const parsed = new URL(publicBaseUrl);
    hosts.add(parsed.host.toLowerCase());
    hosts.add(parsed.hostname.toLowerCase());
  } catch {
    // Fallback handled by explicit list
  }
  const envHosts = (process.env.ALLOWED_PUBLIC_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  for (const h of envHosts) hosts.add(h);
  for (const h of explicit ?? []) {
    const clean = h.trim().toLowerCase();
    if (clean) hosts.add(clean);
  }
  return hosts;
}

function suggestVendorForCallback(redirectUri: string): string {
  try {
    const host = new URL(redirectUri).hostname.toLowerCase();
    if (host === 'chatgpt.com' || host === 'openai.com') return 'openai';
    if (host === 'claude.ai' || host === 'anthropic.com') return 'anthropic';
    if (host === 'gemini.google.com' || host === 'aistudio.google.com') return 'google';
  } catch { /* fallback to custom */ }
  return 'custom';
}

const KNOWN_OAUTH_CALLBACK_HOSTS = ['claude.ai', 'chatgpt.com', 'gemini.google.com', 'aistudio.google.com'];
const PKCE_REQUIRED_MESSAGE = 'PKCE required: code_challenge must be a 43-128 character base64url S256 challenge.';
function isValidPkceChallenge(challenge: unknown, method?: unknown): boolean {
  if (method !== undefined && method !== 'S256') return false;
  return typeof challenge === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(challenge);
}
const OAUTH_MAX_REDIRECT_URIS = 10;
const OAUTH_MAX_REDIRECT_URI_LENGTH = 2048;
const OAUTH_MAX_CLIENT_NAME_LENGTH = 64;
const OAUTH_REGISTER_WINDOW_MS = 10 * 60 * 1000;
const OAUTH_REGISTER_MAX_PER_IP = 20;
const OAUTH_REGISTER_MAX_TRACKED_IPS = 5000;

function isLoopbackHostname(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1';
}

export function isAllowedOAuthRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > OAUTH_MAX_REDIRECT_URI_LENGTH) return false;
  if (/[\u0000-\u0020\u007f]/.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash || raw.includes('#')) return false;
  if (url.protocol === 'https:') return Boolean(url.hostname);
  return url.protocol === 'http:' && isLoopbackHostname(url.hostname.toLowerCase());
}

function sanitizeOAuthClientName(raw: unknown): string {
  if (typeof raw !== 'string') return 'MCP Client';
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, OAUTH_MAX_CLIENT_NAME_LENGTH);
  return clean || 'MCP Client';
}

export function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export class HubAuthService {
  private readonly googleClientId: string;
  private readonly googleClientSecret: string;
  private readonly sessionSecret: string;
  private readonly sessionVerifySecrets: string[];
  private readonly ownerAdminKeys: string[];
  private readonly configuredCookieDomain: string;
  private readonly userWorkspaces: Record<string, EnvUserWorkspaceGrant>;
  private readonly hasEnvSeededUsersConfigured: boolean;
  private readonly allowedPublicHosts: Set<string>;
  private readonly isLocalDevHub: boolean;
  private readonly signupMode: SignupMode;
  private readonly fetchImpl: typeof fetch;
  private readonly trustedOAuthCallbackHosts: Set<string>;
  private readonly oauthRegisterAttempts = new Map<string, number[]>();
  private readonly onSessionRevoked?: (sessionId: string) => void;

  constructor(
    private readonly store: CouncilStore,
    private readonly publicBaseUrl: string,
    private readonly ownerAdminKey: string,
    googleOptions?: GoogleAuthOptions,
  ) {
    this.googleClientId = googleOptions?.clientId ?? process.env.GOOGLE_OAUTH_CLIENT_ID ?? '';
    this.googleClientSecret = googleOptions?.clientSecret ?? process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? '';
    this.isLocalDevHub =
      process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(publicBaseUrl);
    this.sessionSecret =
      googleOptions?.sessionSecret ??
      process.env.COUNCIL_SESSION_SECRET ??
      (ownerAdminKey && (this.isLocalDevHub || ownerAdminKey !== 'dev-owner-key')
        ? createHash('sha256').update(`ci-session:${ownerAdminKey}`).digest('hex')
        : randomBytes(32).toString('hex'));
    this.sessionVerifySecrets = [...new Set([this.sessionSecret, ...(googleOptions?.sessionVerifySecrets ?? [])].filter(Boolean))];
    this.ownerAdminKeys = [...new Set([ownerAdminKey, ...(googleOptions?.ownerAdminKeys ?? [])].filter(Boolean))];
    this.configuredCookieDomain = (
      googleOptions?.sessionCookieDomain ??
      process.env.COUNCIL_SESSION_COOKIE_DOMAIN ??
      ''
    ).trim().toLowerCase();
    this.userWorkspaces = buildUserWorkspaceMap(googleOptions);
    this.hasEnvSeededUsersConfigured =
      googleOptions?.userWorkspaces !== undefined
        ? Object.keys(this.userWorkspaces).length > 0
        : Object.keys(this.userWorkspaces).length > 0 || Boolean((process.env.COUNCIL_OWNER_EMAILS ?? '').trim() || (process.env.COUNCIL_USER_WORKSPACES ?? '').trim());
    this.allowedPublicHosts = buildAllowedPublicHosts(publicBaseUrl, googleOptions?.allowedPublicHosts);
    const rawSignupMode = (googleOptions?.signupMode ?? process.env.COUNCIL_SIGNUP_MODE ?? 'invite_only').trim().toLowerCase();
    this.signupMode =
      rawSignupMode === 'open_beta' || rawSignupMode === 'allowlist' || rawSignupMode === 'invite_only'
        ? rawSignupMode
        : 'invite_only';
    this.fetchImpl = googleOptions?.fetchImpl ?? fetch;
    this.trustedOAuthCallbackHosts = new Set([
      ...KNOWN_OAUTH_CALLBACK_HOSTS,
      ...(process.env.COUNCIL_OAUTH_TRUSTED_REDIRECT_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
    ]);
    this.onSessionRevoked = googleOptions?.onSessionRevoked;
  }

  isGoogleSignInEnabled(): boolean {
    return Boolean(this.googleClientId && this.googleClientSecret);
  }

  getSignupMode(): SignupMode {
    return this.signupMode;
  }

  async canProvisionNewUser(inviteCodeHash?: string | null): Promise<boolean> {
    if (this.signupMode === 'allowlist' || (await this.needsBootstrap())) return false;
    if (this.signupMode === 'open_beta') return true;
    if (!inviteCodeHash) return false;
    return Boolean(await this.store.findActiveBetaInviteByCodeHash(inviteCodeHash));
  }

  async provisionNewUserIfAllowed(
    email: string,
    displayName: string,
    inviteCodeHash?: string | null,
  ): Promise<{ allowedWorkspaces: WorkspaceId[]; finalizeWorkspaces: WorkspaceId[]; isAdmin: boolean } | null> {
    if (this.signupMode === 'allowlist' || (await this.needsBootstrap())) return null;
    const allowOpenBeta = this.signupMode === 'open_beta';
    if (!allowOpenBeta && !inviteCodeHash) return null;
    const provisioned = await this.store.provisionInvitedOrOpenUser({
      email,
      displayName,
      inviteCodeHash: inviteCodeHash ?? null,
      allowOpenBeta,
      defaultQuota: {
        maxCouncils: DEFAULT_INVITE_MAX_COUNCILS,
        creditCapUsd: DEFAULT_INVITE_CREDIT_CAP_USD,
        perCouncilCapUsd: DEFAULT_INVITE_PER_COUNCIL_CAP_USD,
      },
    });
    if (!provisioned || provisioned.allowedWorkspaces.length === 0) return null;
    return {
      allowedWorkspaces: [...provisioned.allowedWorkspaces],
      finalizeWorkspaces: [...(provisioned.finalizeWorkspaces ?? [])],
      isAdmin: false,
    };
  }

  getEnvUserWorkspaces(): Record<string, WorkspaceId[]> {
    return Object.fromEntries(Object.entries(this.userWorkspaces).map(([k, v]) => [k, [...v.workspaces]]));
  }

  getEnvUserFinalizeWorkspaces(): Record<string, WorkspaceId[]> {
    return Object.fromEntries(Object.entries(this.userWorkspaces).map(([k, v]) => [k, [...v.finalizeWorkspaces]]));
  }

  isEnvSeededUser(email: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.userWorkspaces, email.trim().toLowerCase());
  }

  isEnvSeededOwner(email: string): boolean {
    const entry = this.userWorkspaces[email.trim().toLowerCase()];
    return Boolean(entry && entry.isAdmin);
  }

  async needsBootstrap(): Promise<boolean> {
    if (this.hasEnvSeededUsersConfigured) return false;
    const [n, boot] = await Promise.all([this.store.countUserAccess(), this.store.getBootstrapState()]);
    return n === 0 && boot === null;
  }
  async isHubOwnerEmail(email: string): Promise<boolean> {
    const norm = email.trim().toLowerCase();
    if (!norm) return false;
    return this.isEnvSeededOwner(norm) || (await this.store.getBootstrapState())?.ownerEmail.trim().toLowerCase() === norm;
  }
  async isHubAdminUser(user: WarRoomUser): Promise<boolean> {
    return user.isAdmin && (!isCookieSessionAuth(user.authMethod) || (await this.isHubOwnerEmail(user.email)));
  }

  async resolveUserAccess(email: string): Promise<{ allowedWorkspaces: WorkspaceId[]; finalizeWorkspaces: WorkspaceId[]; isAdmin: boolean } | null> {
    const normEmail = email.trim().toLowerCase();
    if (!normEmail) return null;
    const dbRecord = await this.store.getUserAccess(normEmail);
    if (dbRecord) {
      const allowedWorkspaces = normalizeWorkspaces(dbRecord.allowedWorkspaces);
      // Fail closed: only env-seeded Hub owners or the single bootstrapped owner retain global admin privileges.
      const isOwner = await this.isHubOwnerEmail(normEmail);
      const isAdmin = allowedWorkspaces.length > 0 && isOwner && Boolean(dbRecord.isAdmin);
      // If a stale non-owner row still has is_admin=true in DB, drop any finalize grants fail-closed.
      const finalizeWorkspaces = isAdmin
        ? [...allowedWorkspaces]
        : dbRecord.isAdmin
          ? []
          : normalizeWorkspaces(dbRecord.finalizeWorkspaces ?? []).filter((w) => allowedWorkspaces.includes(w));
      return { allowedWorkspaces, finalizeWorkspaces, isAdmin };
    }
    const envEntry = this.userWorkspaces[normEmail];
    if (!envEntry || envEntry.workspaces.length === 0) return null;
    const isAdmin = envEntry.isAdmin;
    const finalizeWorkspaces = isAdmin
      ? [...envEntry.workspaces]
      : envEntry.finalizeWorkspaces.filter((w) => envEntry.workspaces.includes(w));
    return { allowedWorkspaces: [...envEntry.workspaces], finalizeWorkspaces, isAdmin };
  }

  notifySessionsRevoked(sessionIds: string[]): void {
    for (const id of sessionIds) this.onSessionRevoked?.(id);
  }

  async revokeSessionsByEmail(email: string): Promise<string[]> {
    const ids = await this.store.deleteUserSessionsByEmail(email.trim().toLowerCase());
    this.notifySessionsRevoked(ids);
    return ids;
  }

  private matchesOwnerAdminKey(candidate: string): boolean {
    if (!candidate || this.ownerAdminKeys.length === 0) return false;
    for (const key of this.ownerAdminKeys) {
      if (!this.isLocalDevHub && key === 'dev-owner-key') continue;
      if (safeEqual(candidate, key)) return true;
    }
    return false;
  }

  private signSessionId(sessionId: string): string {
    const sig = createHmac('sha256', this.sessionSecret).update(sessionId).digest('base64url');
    return `${sessionId}.${sig}`;
  }

  private verifySignedSession(rawCookie: string | undefined): string | null {
    if (!rawCookie) return null;
    const dot = rawCookie.lastIndexOf('.');
    if (dot <= 0) return null;
    const sessionId = rawCookie.slice(0, dot);
    const sig = rawCookie.slice(dot + 1);
    for (const secret of this.sessionVerifySecrets) {
      const expected = createHmac('sha256', secret).update(sessionId).digest('base64url');
      if (safeEqual(sig, expected)) return sessionId;
    }
    return null;
  }

  private signOAuthStateCookie(state: string, returnTo?: string, inviteCodeHash?: string): string {
    const payload = Buffer.from(
      JSON.stringify({ s: state, ...(returnTo ? { r: returnTo } : {}), ...(inviteCodeHash ? { i: inviteCodeHash } : {}) }),
      'utf8',
    ).toString('base64url');
    const sig = createHmac('sha256', this.sessionSecret).update(`oauth-state:${payload}`).digest('base64url');
    return `${payload}.${sig}`;
  }

  private verifyOAuthStateCookie(rawCookie: string | undefined): { state: string; returnTo?: string; inviteCodeHash?: string } | null {
    if (!rawCookie) return null;
    const dot = rawCookie.lastIndexOf('.');
    if (dot <= 0) return null;
    const payload = rawCookie.slice(0, dot);
    const sig = rawCookie.slice(dot + 1);
    const matched = this.sessionVerifySecrets.some((s) => safeEqual(sig, createHmac('sha256', s).update(`oauth-state:${payload}`).digest('base64url')));
    if (!matched) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { s?: unknown; r?: unknown; i?: unknown };
      if (typeof parsed.s !== 'string' || !parsed.s) return null;
      return {
        state: parsed.s,
        ...(typeof parsed.r === 'string' && parsed.r ? { returnTo: parsed.r } : {}),
        ...(typeof parsed.i === 'string' && /^[a-f0-9]{64}$/.test(parsed.i) ? { inviteCodeHash: parsed.i } : {}),
      };
    } catch { return null; }
  }

  private oauthCsrfMaterial(sessionId: string, p: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): string {
    return `oauth-approve:${sessionId}:${p.clientId}:${p.redirectUri}:${p.state}:${p.codeChallenge}`;
  }

  private computeOAuthCsrfToken(sessionId: string, p: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): string {
    return createHmac('sha256', this.sessionSecret).update(this.oauthCsrfMaterial(sessionId, p)).digest('base64url');
  }

  private verifyOAuthCsrfToken(token: string, sessionId: string, p: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): boolean {
    if (!token) return false;
    const material = this.oauthCsrfMaterial(sessionId, p);
    return this.sessionVerifySecrets.some((s) => safeEqual(token, createHmac('sha256', s).update(material).digest('base64url')));
  }

  private getMcpRootHostname(): string | null {
    try {
      const host = new URL(this.publicBaseUrl).hostname.toLowerCase();
      if (host.startsWith('mcp.') && host.slice(4).includes('.')) return host.slice(4);
    } catch { /* ignore */ }
    return null;
  }

  getWarRoomBaseUrl(): string {
    const fallback = this.publicBaseUrl.replace(/\/+$/, '');
    const mcpRoot = this.getMcpRootHostname();
    if (!mcpRoot || !this.allowedPublicHosts.has(mcpRoot)) return fallback;
    try {
      const parsed = new URL(this.publicBaseUrl);
      if (parsed.protocol === 'https:') {
        return `https://${mcpRoot}${parsed.port ? `:${parsed.port}` : ''}`;
      }
    } catch { /* fallback */ }
    return fallback;
  }

  getCanonicalWarRoomRedirectOrigin(req: Request): string | null {
    const mcpRoot = this.getMcpRootHostname();
    if (!mcpRoot || !this.allowedPublicHosts.has(mcpRoot)) return null;
    const rawHost = (req.get('x-forwarded-host') || req.get('host') || '')
      .split(',')[0]
      .trim()
      .toLowerCase()
      .replace(/:\d+$/, '');
    if (rawHost !== `mcp.${mcpRoot}`) return null;
    const reqOrigin = this.getRequestOrigin(req);
    try {
      const reqUrl = new URL(reqOrigin);
      const baseUrl = new URL(this.publicBaseUrl);
      if (
        baseUrl.protocol === 'https:' &&
        reqUrl.protocol === 'https:' &&
        reqUrl.hostname.toLowerCase() === `mcp.${mcpRoot}`
      ) {
        return `https://${mcpRoot}${baseUrl.port ? `:${baseUrl.port}` : ''}`;
      }
    } catch { /* ignore */ }
    return null;
  }

  canShareSessionAcrossOrigins(originA: string, originB: string): boolean {
    const domA = this.getSessionCookieDomain(originA);
    const domB = this.getSessionCookieDomain(originB);
    return Boolean(domA && domB && domA === domB);
  }

  private getSessionCookieDomain(origin: string): string | undefined {
    if (!this.configuredCookieDomain) return undefined;
    let hostname: string;
    try { hostname = new URL(origin).hostname.toLowerCase(); } catch { return undefined; }
    if (isLocalhostHost(hostname)) return undefined;
    const bare = this.configuredCookieDomain.replace(/^\./, '');
    return bare.includes('.') && (hostname === bare || hostname.endsWith(`.${bare}`)) ? `.${bare}` : undefined;
  }

  private sanitizeOAuthReturnTo(raw: string | undefined, req: Request): string | null {
    if (!raw || raw.length > 2048 || /[\r\n]/.test(raw)) return null;
    const trimmed = raw.trim();
    if (trimmed.startsWith('/oauth/authorize?') && !trimmed.startsWith('//')) return trimmed;
    try {
      const parsed = new URL(trimmed);
      if (parsed.pathname !== '/oauth/authorize' || !parsed.search) return null;
      const pOrigin = parsed.origin.toLowerCase();
      if (pOrigin === this.getRequestOrigin(req).toLowerCase() || pOrigin === new URL(this.publicBaseUrl).origin.toLowerCase()) return parsed.toString();
      if (parsed.protocol === 'https:' && (this.allowedPublicHosts.has(parsed.host.toLowerCase()) || this.allowedPublicHosts.has(parsed.hostname.toLowerCase()))) {
        return parsed.toString();
      }
    } catch { /* reject */ }
    return null;
  }

  private buildGoogleSignInUrlForAuthorize(req: Request): string {
    const reqOrigin = this.getRequestOrigin(req);
    const rel = req.originalUrl.startsWith('/oauth/authorize') ? req.originalUrl : `/oauth/authorize?${new URLSearchParams(req.query as Record<string, string>).toString()}`;
    const mcpRoot = this.getMcpRootHostname();
    try {
      if (
        mcpRoot &&
        new URL(reqOrigin).hostname.toLowerCase() === `mcp.${mcpRoot}` &&
        this.allowedPublicHosts.has(mcpRoot) &&
        this.getSessionCookieDomain(`https://${mcpRoot}`) &&
        this.getSessionCookieDomain(reqOrigin)
      ) {
        return `https://${mcpRoot}/auth/google/start?return_to=${encodeURIComponent(`${reqOrigin}${rel}`)}`;
      }
    } catch { /* fallback */ }
    return `/auth/google/start?return_to=${encodeURIComponent(rel)}`;
  }

  getRequestOrigin(req: Request): string {
    const fallback = this.publicBaseUrl.replace(/\/$/, '');
    const rawHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim().toLowerCase();
    if (!rawHost) return fallback;
    const hostnameOnly = rawHost.replace(/:\d+$/, '');
    const isAllowedLocal = this.isLocalDevHub && isLocalhostHost(rawHost);
    const isAllowedPublic = this.allowedPublicHosts.has(rawHost) || this.allowedPublicHosts.has(hostnameOnly);
    if (!isAllowedLocal && !isAllowedPublic) {
      return fallback;
    }
    const rawProto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim().toLowerCase();
    const proto = isLocalhostHost(rawHost) ? (rawProto === 'https' ? 'https' : 'http') : 'https';
    return `${proto}://${rawHost}`;
  }

  isAllowedCsrfOrigin(req: Request): boolean {
    const originHeader = req.get('origin');
    const refererHeader = req.get('referer');
    const source = originHeader || refererHeader;
    if (!source) return true;
    try {
      const parsed = new URL(source);
      const sourceOrigin = parsed.origin.toLowerCase();
      const requestOrigin = this.getRequestOrigin(req).toLowerCase();
      if (sourceOrigin === requestOrigin) return true;
      const baseOrigin = new URL(this.publicBaseUrl).origin.toLowerCase();
      if (sourceOrigin === baseOrigin) return true;
      if (parsed.protocol === 'https:' && (this.allowedPublicHosts.has(parsed.host.toLowerCase()) || this.allowedPublicHosts.has(parsed.hostname.toLowerCase()))) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private formatCookie(name: string, value: string, maxAgeSec: number, secure: boolean, domain?: string): string {
    const parts = [
      `${name}=${encodeURIComponent(value)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAgeSec}`,
    ];
    if (domain) parts.push(`Domain=${domain}`);
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  async createSessionForUser(
    req: Request, res: Response,
    p: { email: string; name: string; picture?: string | null; allowedWorkspaces: WorkspaceId[]; finalizeWorkspaces?: WorkspaceId[]; isAdmin: boolean; authMethod: CookieSessionAuthMethod; extraCookies?: string[] },
  ): Promise<WarRoomUser> {
    const id = `sess_${randomBytes(24).toString('base64url')}`, now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    const email = p.email.trim().toLowerCase(), name = p.name.trim() || email, picture = p.picture ?? null;
    const finalizeWorkspaces = p.isAdmin
      ? [...p.allowedWorkspaces]
      : normalizeWorkspaces(p.finalizeWorkspaces ?? []).filter((w) => p.allowedWorkspaces.includes(w));
    await this.store.saveUserSession({ id, email, name, picture, allowedWorkspaces: p.allowedWorkspaces, finalizeWorkspaces, isAdmin: p.isAdmin, authMethod: p.authMethod, expiresAt, createdAt: now.toISOString() });
    const origin = this.getRequestOrigin(req);
    const cookie = this.formatCookie(SESSION_COOKIE, this.signSessionId(id), Math.floor(SESSION_TTL_MS / 1000), origin.startsWith('https://'), this.getSessionCookieDomain(origin));
    res.setHeader('Set-Cookie', [...(p.extraCookies ?? []), cookie]);
    return { actorId: email, email, name, picture, allowedWorkspaces: [...p.allowedWorkspaces], finalizeWorkspaces, isAdmin: p.isAdmin, authMethod: p.authMethod, sessionId: id, sessionExpiresAt: expiresAt };
  }

  async authenticateSession(req: Request): Promise<UserSessionRecord | null> {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = this.verifySignedSession(cookies[SESSION_COOKIE]);
    if (!sessionId) return null;
    const session = await this.store.findUserSession(sessionId);
    if (!session) return null;
    const expMs = Date.parse(session.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= Date.now()) {
      await this.store.deleteUserSession(sessionId);
      return null;
    }
    const live = await this.resolveUserAccess(session.email);
    if (!live || live.allowedWorkspaces.length === 0) return null;
    const effectiveWorkspaces = session.allowedWorkspaces.filter((w) => live.allowedWorkspaces.includes(w));
    if (effectiveWorkspaces.length === 0) return null;
    const effectiveAdmin = session.isAdmin && live.isAdmin;
    return {
      ...session,
      allowedWorkspaces: effectiveWorkspaces,
      finalizeWorkspaces: effectiveAdmin
        ? [...effectiveWorkspaces]
        : live.finalizeWorkspaces.filter((w) => effectiveWorkspaces.includes(w)),
      isAdmin: effectiveAdmin,
    };
  }

  async grantSessionWorkspace(sessionId: string, workspaceId: WorkspaceId): Promise<void> {
    // UPDATE-only on active sessions so revoked/expired sessions can never be resurrected.
    await this.store.addWorkspaceToActiveSession(sessionId, workspaceId);
  }

  async listKnownWorkspaces(req?: Request): Promise<WorkspaceId[]> {
    const out: WorkspaceId[] = ['personal'];
    const add = (ws: unknown) => {
      const parsed = WorkspaceIdSchema.safeParse(ws);
      if (parsed.success && !out.includes(parsed.data)) out.push(parsed.data);
    };
    for (const row of await this.store.listWorkspaces()) add(row.id);
    for (const entry of Object.values(this.userWorkspaces)) for (const ws of entry.workspaces) add(ws);
    for (const row of await this.store.listUserAccess()) for (const ws of row.allowedWorkspaces) add(ws);
    if (req) {
      add(req.query?.workspace);
      add(req.query?.workspaceId);
      add(req.headers['x-council-workspace']);
      if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
        const b = req.body as Record<string, unknown>;
        add(b.workspaceId);
        if (Array.isArray(b.allowedWorkspaces)) for (const w of b.allowedWorkspaces) add(w);
      }
    }
    return out;
  }

  async authenticateWarRoom(req: Request): Promise<WarRoomUser | null> {
    if (this.isLocalDevHub && process.env.COUNCIL_DEV_OPEN_UI === 'true') {
      const allowedWorkspaces = await this.listKnownWorkspaces(req);
      return {
        actorId: 'owner',
        email: 'dev@localhost',
        name: 'Local Dev Owner',
        picture: null,
        allowedWorkspaces,
        finalizeWorkspaces: [...allowedWorkspaces],
        isAdmin: true,
        authMethod: 'dev_open',
      };
    }

    const header = req.headers.authorization;
    if (header && header.startsWith('Bearer ')) {
      const raw = header.slice('Bearer '.length).trim();
      if (this.matchesOwnerAdminKey(raw)) {
        const allowedWorkspaces = await this.listKnownWorkspaces(req);
        return {
          actorId: 'owner',
          email: 'owner@councilit.ai',
          name: 'Owner Key',
          picture: null,
          allowedWorkspaces,
          finalizeWorkspaces: [...allowedWorkspaces],
          isAdmin: true,
          authMethod: 'owner_key',
        };
      }
    }

    const session = await this.authenticateSession(req);
    if (!session) return null;
    return {
      actorId: session.email,
      email: session.email,
      name: session.name,
      picture: session.picture,
      allowedWorkspaces: session.allowedWorkspaces,
      finalizeWorkspaces: session.finalizeWorkspaces ?? (session.isAdmin ? [...session.allowedWorkspaces] : []),
      isAdmin: session.isAdmin,
      authMethod: session.authMethod ?? 'google',
      sessionId: session.id,
      sessionExpiresAt: session.expiresAt,
    };
  }

  async issueSeatToken(params: {
    workspaceId: WorkspaceId;
    councilId?: string | null;
    seatId: string;
    vendor: string;
    modelId?: string;
    scopes?: string[];
    assignmentId?: string | null;
    expiresAt?: string | null;
  }): Promise<{ rawToken: string; record: SeatTokenRecord }> {
    const cleanSeatId = params.seatId.trim();
    if (!cleanSeatId || cleanSeatId.includes(':')) {
      throw new Error('Invalid seatId (must be non-empty and must not contain ":").');
    }
    const rawToken = `ci_seat_${randomBytes(24).toString('base64url')}`;
    const record: SeatTokenRecord = {
      id: `tok_${randomUUID().slice(0, 8)}`,
      tokenHash: hashToken(rawToken),
      workspaceId: params.workspaceId,
      councilId: params.councilId ?? null,
      seatId: cleanSeatId,
      vendor: params.vendor,
      modelId: params.modelId ?? 'vendor-managed',
      scopes: params.scopes ?? ['council:read', 'council:post'],
      assignmentId: params.assignmentId ?? null,
      expiresAt: params.expiresAt ?? null,
      revokedAt: null,
      createdAt: new Date().toISOString(),
    };
    await this.store.saveToken(record);
    return { rawToken, record };
  }

  async authenticateRequest(req: Request): Promise<AuthContext | null> {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) return null;
    const raw = header.slice('Bearer '.length).trim();
    if (!raw) return null;

    // Owner admin token
    if (this.matchesOwnerAdminKey(raw)) {
      const rawWorkspace = req.headers['x-council-workspace'];
      let workspaceId: WorkspaceId = 'personal';
      if (rawWorkspace !== undefined) {
        const parsedWorkspace = WorkspaceIdSchema.safeParse(rawWorkspace);
        if (!parsedWorkspace.success) return null;
        workspaceId = parsedWorkspace.data;
      }
      return {
        tokenId: null,
        seatId: 'owner',
        vendor: 'owner',
        modelId: 'human',
        workspaceId,
        councilId: null,
        scopes: ['council:read', 'council:post', 'council:chair', 'council:owner'],
        isOwner: true,
        isGlobalAdmin: true,
      };
    }

    const record = await this.store.findTokenByHash(hashToken(raw));
    if (!record) return null;
    if (record.expiresAt && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now())) {
      return null;
    }
    return {
      tokenId: record.id,
      assignmentId: record.assignmentId ?? null,
      seatId: record.seatId,
      vendor: record.vendor,
      modelId: record.modelId,
      workspaceId: record.workspaceId,
      councilId: record.councilId,
      scopes: record.scopes,
      isOwner: record.scopes.includes('council:owner'),
      isGlobalAdmin: false,
    };
  }

  mountGoogleAuthRoutes(app: Express, opts?: { isMagicLinkEnabled?: () => boolean }): void {
    app.get('/auth/me', async (req: Request, res: Response) => {
      const user = await this.authenticateWarRoom(req);
      const quota = user && !user.isAdmin ? await this.store.getUserQuota(user.email) : null;
      res.json({
        authenticated: Boolean(user),
        googleSignInEnabled: this.isGoogleSignInEnabled(),
        magicLinkEnabled: Boolean(opts?.isMagicLinkEnabled?.()),
        needsBootstrap: await this.needsBootstrap(),
        signupMode: this.getSignupMode(),
        user,
        ...(quota ? { quota } : {}),
      });
    });

    app.post('/auth/logout', async (req: Request, res: Response) => {
      if (!this.isAllowedCsrfOrigin(req)) {
        res.status(403).json({ error: 'csrf_origin_mismatch' });
        return;
      }
      const cookies = parseCookies(req.headers.cookie);
      const sessionId = this.verifySignedSession(cookies[SESSION_COOKIE]);
      if (sessionId) {
        await this.store.deleteUserSession(sessionId);
        this.onSessionRevoked?.(sessionId);
      }
      const origin = this.getRequestOrigin(req);
      const isHttps = origin.startsWith('https://');
      const cookieDomain = this.getSessionCookieDomain(origin);
      const clearCookies = [this.formatCookie(SESSION_COOKIE, '', 0, isHttps)];
      if (cookieDomain) clearCookies.push(this.formatCookie(SESSION_COOKIE, '', 0, isHttps, cookieDomain));
      res.setHeader('Set-Cookie', clearCookies);
      res.json({ ok: true });
    });

    app.get('/auth/google/start', (req: Request, res: Response) => {
      if (!this.isGoogleSignInEnabled()) {
        res.status(503).send('Google Sign-In is not configured on this Council It Hub yet.');
        return;
      }
      const state = randomBytes(20).toString('base64url');
      const returnTo = this.sanitizeOAuthReturnTo(typeof req.query.return_to === 'string' ? req.query.return_to : undefined, req);
      const rawInvite = typeof req.query.invite === 'string' ? req.query.invite.trim() : '';
      const validInvite = isValidInviteCodeFormat(rawInvite) ? rawInvite : '';
      const inviteCodeHash = validInvite ? hashToken(validInvite) : undefined;
      const origin = this.getRequestOrigin(req);
      const canonicalOrigin = this.getCanonicalWarRoomRedirectOrigin(req);
      if (canonicalOrigin) {
        const inviteQs = validInvite ? `invite=${encodeURIComponent(validInvite)}` : '';
        if (!returnTo) {
          res.redirect(302, `${canonicalOrigin}/auth/google/start${inviteQs ? `?${inviteQs}` : ''}`);
          return;
        }
        const absReturnTo = returnTo.startsWith('/') ? `${origin}${returnTo}` : returnTo;
        if (this.canShareSessionAcrossOrigins(canonicalOrigin, origin) && absReturnTo.length <= 2048) {
          res.redirect(302, `${canonicalOrigin}/auth/google/start?return_to=${encodeURIComponent(absReturnTo)}${inviteQs ? `&${inviteQs}` : ''}`);
          return;
        }
      }
      const isHttps = origin.startsWith('https://');
      const redirectUri = `${origin}/auth/google/callback`;
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.searchParams.set('client_id', this.googleClientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid email profile');
      url.searchParams.set('state', state);
      url.searchParams.set('prompt', 'select_account');
      res.setHeader(
        'Set-Cookie',
        this.formatCookie(OAUTH_STATE_COOKIE, this.signOAuthStateCookie(state, returnTo ?? undefined, inviteCodeHash), 600, isHttps),
      );
      res.redirect(302, url.toString());
    });

    app.get('/auth/google/callback', async (req: Request, res: Response) => {
      if (!this.isGoogleSignInEnabled()) {
        res.status(503).send('Google Sign-In is not configured.');
        return;
      }
      const origin = this.getRequestOrigin(req);
      const isHttps = origin.startsWith('https://');
      const clearStateCookie = this.formatCookie(OAUTH_STATE_COOKIE, '', 0, isHttps);
      const code = String(req.query.code ?? '');
      const state = String(req.query.state ?? '');
      const cookies = parseCookies(req.headers.cookie);
      const stateRecord = this.verifyOAuthStateCookie(cookies[OAUTH_STATE_COOKIE]);
      if (!code || !state || !stateRecord || !safeEqual(state, stateRecord.state)) {
        res.setHeader('Set-Cookie', clearStateCookie);
        res.status(400).send('Invalid or expired Google OAuth state. Please try signing in again.');
        return;
      }

      const redirectUri = `${origin}/auth/google/callback`;

      try {
        const tokenRes = await this.fetchImpl('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
          body: new URLSearchParams({
            code,
            client_id: this.googleClientId,
            client_secret: this.googleClientSecret,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
          }),
        });
        const tokenJson = tokenRes.ok ? ((await tokenRes.json()) as { access_token?: string }) : {};
        if (!tokenJson.access_token) {
          res.setHeader('Set-Cookie', clearStateCookie);
          res.status(502).send('Google token exchange failed.');
          return;
        }
        const userRes = await this.fetchImpl('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: `Bearer ${tokenJson.access_token}` },
          signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
        });
        const profile = userRes.ok
          ? ((await userRes.json()) as { email?: string; email_verified?: boolean; name?: string; picture?: string })
          : {};
        const email = (profile.email ?? '').trim().toLowerCase();
        if (!email || profile.email_verified !== true) {
          res.setHeader('Set-Cookie', clearStateCookie);
          res.status(403).send('A verified Google email address is required.');
          return;
        }
        let access = await this.resolveUserAccess(email);
        if (!access || access.allowedWorkspaces.length === 0) {
          access = await this.provisionNewUserIfAllowed(email, profile.name?.trim() || '', stateRecord.inviteCodeHash);
        }
        if (!access || access.allowedWorkspaces.length === 0) {
          res.setHeader('Set-Cookie', clearStateCookie);
          res
            .status(403)
            .type('html')
            .send(
              `<!doctype html><html><body style="font-family:system-ui;max-width:460px;margin:48px auto;padding:20px;"><h2>Invitation Required</h2><p><strong>${escapeHtml(email)}</strong> needs an active Council It invite link to get started.</p><p><a href="/">Back to Council It</a></p></body></html>`,
            );
          return;
        }
        await this.createSessionForUser(req, res, {
          email, name: profile.name?.trim() || email, picture: profile.picture ?? null,
          allowedWorkspaces: access.allowedWorkspaces, finalizeWorkspaces: access.finalizeWorkspaces, isAdmin: access.isAdmin, authMethod: 'google',
          extraCookies: [clearStateCookie],
        });
        const safeReturn = this.sanitizeOAuthReturnTo(stateRecord.returnTo, req);
        res.redirect(302, safeReturn ?? '/');
      } catch {
        res.setHeader('Set-Cookie', clearStateCookie);
        res.status(500).send('Google Sign-In failed. Please try again.');
      }
    });
  }

  isTrustedOAuthRedirectUri(redirectUri: string): boolean {
    try {
      const host = new URL(redirectUri).hostname.toLowerCase();
      return isLoopbackHostname(host) || this.trustedOAuthCallbackHosts.has(host);
    } catch {
      return false;
    }
  }

  private allowOAuthRegisterAttempt(clientIp: string): boolean {
    const cutoff = Date.now() - OAUTH_REGISTER_WINDOW_MS;
    if (this.oauthRegisterAttempts.size >= OAUTH_REGISTER_MAX_TRACKED_IPS) {
      for (const [ip, list] of this.oauthRegisterAttempts.entries()) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (fresh.length === 0) this.oauthRegisterAttempts.delete(ip);
        else this.oauthRegisterAttempts.set(ip, fresh);
      }
      if (!this.oauthRegisterAttempts.has(clientIp) && this.oauthRegisterAttempts.size >= OAUTH_REGISTER_MAX_TRACKED_IPS) return false;
    }
    const recent = (this.oauthRegisterAttempts.get(clientIp) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= OAUTH_REGISTER_MAX_PER_IP) return false;
    recent.push(Date.now());
    this.oauthRegisterAttempts.set(clientIp, recent);
    return true;
  }

  mountOAuthRoutes(app: Express): void {
    // RFC 9728 Protected Resource Metadata (required by MCP OAuth 2.1 clients)
    app.get('/.well-known/oauth-protected-resource', (_req: Request, res: Response) => {
      res.json({
        resource: `${this.publicBaseUrl}/mcp`,
        authorization_servers: [this.publicBaseUrl],
        bearer_methods_supported: ['header'],
        scopes_supported: ['council:read', 'council:post', 'council:chair', 'council:owner'],
      });
    });

    // RFC 8414 Authorization Server Metadata (with DCR RFC 7591) + OIDC alias for ChatGPT
    const authServerMetadata = {
      issuer: this.publicBaseUrl,
      authorization_endpoint: `${this.publicBaseUrl}/oauth/authorize`,
      token_endpoint: `${this.publicBaseUrl}/oauth/token`,
      registration_endpoint: `${this.publicBaseUrl}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['council:read', 'council:post', 'council:chair', 'council:owner'],
    };
    app.get('/.well-known/oauth-authorization-server', (_req: Request, res: Response) => {
      res.json(authServerMetadata);
    });
    app.get('/.well-known/openid-configuration', (_req: Request, res: Response) => {
      res.json(authServerMetadata);
    });
    app.get('/.well-known/oauth-protected-resource/mcp', (_req: Request, res: Response) => {
      res.json({
        resource: `${this.publicBaseUrl}/mcp`,
        authorization_servers: [this.publicBaseUrl],
        bearer_methods_supported: ['header'],
        scopes_supported: ['council:read', 'council:post', 'council:chair', 'council:owner'],
      });
    });

    // RFC 7591 Dynamic Client Registration (for Claude, ChatGPT, Devin, Antigravity)
    app.post('/oauth/register', async (req: Request, res: Response) => {
      if (!this.allowOAuthRegisterAttempt(req.ip || req.socket.remoteAddress || 'unknown')) {
        res.status(429).json({ error: 'rate_limited' });
        return;
      }
      const body = req.body ?? {};
      const redirectUris: unknown[] = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (redirectUris.length === 0) {
        res.status(400).json({ error: 'invalid_client_metadata', error_description: 'redirect_uris required' });
        return;
      }
      if (redirectUris.length > OAUTH_MAX_REDIRECT_URIS || !redirectUris.every(isAllowedOAuthRedirectUri)) {
        res.status(400).json({
          error: 'invalid_redirect_uri',
          error_description: 'redirect_uris must be https:// (or http://127.0.0.1 / http://localhost) URIs without credentials, whitespace, or fragments',
        });
        return;
      }
      const clientId = `ci_client_${randomUUID().slice(0, 12)}`;
      const client: OAuthClientRecord = {
        clientId,
        clientName: sanitizeOAuthClientName(body.client_name),
        redirectUris: redirectUris as string[],
      };
      await this.store.saveOAuthClient(client);
      res.status(201).json({
        client_id: client.clientId,
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: 'none',
      });
    });

    // Authorization endpoint: supports signed-in Google session OR owner approval key
    app.get('/oauth/authorize', async (req: Request, res: Response) => {
      const clientId = String(req.query.client_id ?? '');
      const redirectUri = String(req.query.redirect_uri ?? '');
      const state = String(req.query.state ?? '');
      const codeChallenge = String(req.query.code_challenge ?? '');
      const client = await this.store.findOAuthClient(clientId);
      if (!client || !client.redirectUris.includes(redirectUri) || !isAllowedOAuthRedirectUri(redirectUri)) {
        res.status(400).send('Unknown client_id or unauthorized redirect_uri.');
        return;
      }
      if (!isValidPkceChallenge(codeChallenge, req.query.code_challenge_method)) {
        res.status(400).send(PKCE_REQUIRED_MESSAGE);
        return;
      }
      const callbackHost = new URL(redirectUri).host;
      const trustedCallback = this.isTrustedOAuthRedirectUri(redirectUri);
      const session = await this.authenticateSession(req);
      const adminSession = session?.isAdmin ? session : null;
      // Never expose private workspace names on unauthenticated GET /oauth/authorize.
      const workspaceChoices: WorkspaceId[] = adminSession ? adminSession.allowedWorkspaces : ['personal'];
      const defaultSeat = client.clientName.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
      let callbackOrigin = redirectUri;
      try {
        const parsedOrigin = new URL(redirectUri).origin;
        if (parsedOrigin && parsedOrigin !== 'null') callbackOrigin = parsedOrigin;
      } catch {
        // Keep raw redirectUri if unparseable
      }
      const csrfToken = adminSession
        ? this.computeOAuthCsrfToken(adminSession.id, { clientId, redirectUri, state, codeChallenge })
        : '';
      const googleSignInUrl = this.isGoogleSignInEnabled() ? this.buildGoogleSignInUrlForAuthorize(req) : null;
      const authStatusHtml = adminSession
        ? `<p style="color:#15803d;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:10px 12px;font-size:13px;">Signed in as Hub admin <strong>${escapeHtml(adminSession.email)}</strong> — approve in 1 click without pasting a key.</p>`
        : session
          ? `<p style="color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:10px 12px;font-size:13px;">Signed in as <strong>${escapeHtml(session.email)}</strong> (non-admin). Sign in with a Hub admin Google account or use the owner key fallback below.</p>`
          : '';
      const googleButtonHtml =
        !adminSession && googleSignInUrl
          ? `<div style="margin:14px 0 18px;">
      <a href="${escapeHtml(googleSignInUrl)}" style="display:inline-block;width:100%;box-sizing:border-box;text-align:center;padding:11px 16px;background:#111827;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Sign in with Google to approve (1-click)</a>
    </div>`
          : '';
      const keyInputHtml = adminSession
        ? `<input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
    <button type="submit" style="padding:10px 18px;font-weight:600;border-radius:8px;cursor:pointer;">Approve &amp; Connect</button>`
        : googleSignInUrl
          ? `<details style="margin:12px 0 16px;">
      <summary style="cursor:pointer;font-size:13px;color:#475569;">Or approve with Owner Token fallback</summary>
      <label style="display:block;margin-top:10px;">Owner Token (or legacy COUNCIL_OWNER_KEY):<br/>
        <input type="password" name="owner_key" required style="width:100%;padding:8px;margin:6px 0 12px;box-sizing:border-box;" />
      </label>
      <button type="submit" style="padding:10px 18px;font-weight:600;border-radius:8px;cursor:pointer;">Approve with Owner Token</button>
    </details>`
          : `<label>Owner Token (or legacy COUNCIL_OWNER_KEY):<br/>
      <input type="password" name="owner_key" required style="width:100%;padding:8px;margin:6px 0 16px;box-sizing:border-box;" />
    </label>
    <button type="submit" style="padding:10px 18px;font-weight:600;border-radius:8px;cursor:pointer;">Approve &amp; Connect</button>`;
      res.type('html').send(`<!doctype html>
<html><body style="font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:48px auto;padding:20px;color:#0f172a;">
  <h2 style="margin-bottom:8px;">Authorize ${escapeHtml(client.clientName)} on Council It</h2>
  <p style="font-size:15px;margin:4px 0 12px;">Tokens will be sent to <strong><code>${escapeHtml(callbackHost)}</code></strong></p>
  ${trustedCallback ? '' : `<p data-oauth-warning="untrusted-callback" style="color:#991b1b;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px 12px;font-size:13px;"><strong>Warning:</strong> <code>${escapeHtml(callbackHost)}</code> is not a known MCP client callback host. The client name is self-reported and may be fake. Only approve if you control or trust this host.</p>`}
  ${authStatusHtml}
  ${googleButtonHtml}
  <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:12px;margin:12px 0 16px;font-size:13px;line-height:1.5;">
    <div><strong>Client:</strong> ${escapeHtml(client.clientName)}</div>
    <div><strong>Callback Origin:</strong> <code>${escapeHtml(callbackOrigin)}</code></div>
    <div><strong>Default Seat:</strong> <code>${escapeHtml(defaultSeat)}</code></div>
    <div><strong>Allowed Workspaces:</strong> ${workspaceChoices.map((w) => `<code>${escapeHtml(w)}</code>`).join(', ')}</div>
  </div>
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
    <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
    <input type="hidden" name="state" value="${escapeHtml(state)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
    <label>Seat Name (e.g. claude-duet, chatgpt-dot, devin-bot):<br/>
      <input name="seat_id" required style="width:100%;padding:8px;margin:6px 0 12px;box-sizing:border-box;" value="${escapeHtml(defaultSeat)}" />
    </label>
    <label>Vendor (owner-attested):<br/>
      <select name="vendor" style="width:100%;padding:8px;margin:6px 0 12px;box-sizing:border-box;">
        ${VALID_VENDORS.map((v) => `<option value="${v}"${v === suggestVendorForCallback(redirectUri) ? ' selected' : ''}>${v}</option>`).join('')}
      </select>
    </label>
    <label>Workspace:<br/>
      <select name="workspace_id" style="width:100%;padding:8px;margin:6px 0 12px;box-sizing:border-box;">
        ${workspaceChoices.map((ws) => `<option value="${escapeHtml(ws)}">${escapeHtml(ws)}</option>`).join('')}
      </select>
    </label>
    <label style="display:block;margin:0 0 12px;font-size:13px;">
      <input type="checkbox" name="grant_owner" value="on"${trustedCallback ? ' checked' : ''} />
      Grant owner control (start, steer &amp; accept councils; without it the seat must already be named in a council to read or post)
    </label>
    ${keyInputHtml}
  </form>
</body></html>`);
    });

    app.post('/oauth/authorize', async (req: Request, res: Response) => {
      const { client_id, redirect_uri, state, code_challenge, code_challenge_method, seat_id, vendor, workspace_id, owner_key, csrf_token, grant_owner } = req.body ?? {};
      const keyValid = typeof owner_key === 'string' && this.matchesOwnerAdminKey(owner_key);
      const session = keyValid ? null : await this.authenticateSession(req);
      // Only global admin key or admin Google session may mint persistent MCP OAuth Bearer tokens.
      if (!keyValid && !session?.isAdmin) {
        res.status(403).send('Owner admin key or admin Google session required to mint MCP tokens.');
        return;
      }
      if (!keyValid && !this.isAllowedCsrfOrigin(req)) {
        res.status(403).send('Cross-origin OAuth approval blocked.');
        return;
      }
      if (
        !keyValid &&
        session &&
        !this.verifyOAuthCsrfToken(typeof csrf_token === 'string' ? csrf_token : '', session.id, {
          clientId: String(client_id ?? ''),
          redirectUri: String(redirect_uri ?? ''),
          state: String(state ?? ''),
          codeChallenge: String(code_challenge ?? ''),
        })
      ) {
        res.status(403).send('Invalid or missing OAuth approval CSRF token.');
        return;
      }
      const client = await this.store.findOAuthClient(String(client_id));
      if (!client || !client.redirectUris.includes(String(redirect_uri)) || !isAllowedOAuthRedirectUri(String(redirect_uri))) {
        res.status(400).send('Invalid OAuth client or redirect URI.');
        return;
      }
      if (!isValidPkceChallenge(code_challenge, code_challenge_method)) {
        res.status(400).send(PKCE_REQUIRED_MESSAGE);
        return;
      }
      const cleanSeatId = String(seat_id || client.clientName).trim();
      if (!cleanSeatId || cleanSeatId.includes(':')) {
        res.status(400).send('Invalid seat_id (must be non-empty and must not contain ":").');
        return;
      }
      const parsedWs = WorkspaceIdSchema.safeParse(workspace_id ? String(workspace_id) : session?.allowedWorkspaces[0] ?? 'personal');
      if (!parsedWs.success) {
        res.status(400).send('Invalid workspace_id.');
        return;
      }
      const resolvedWorkspace = parsedWs.data;
      if (session && !session.allowedWorkspaces.includes(resolvedWorkspace)) {
        res.status(403).send(`Workspace '${resolvedWorkspace}' is not permitted for ${session.email}.`);
        return;
      }
      const explicitVendor =
        typeof vendor === 'string' && (VALID_VENDORS as readonly string[]).includes(vendor) ? vendor : null;
      const attestedVendor = explicitVendor ?? 'custom';
      const scopes = ['council:read', 'council:post', 'council:oauth'];
      if (grant_owner === 'on' || grant_owner === 'true' || grant_owner === '1') scopes.push('council:owner');
      if (explicitVendor && explicitVendor !== 'custom') scopes.push('council:vendor_verified');
      const code = `ci_code_${randomBytes(18).toString('base64url')}`;
      await this.store.saveOAuthCode({
        code,
        clientId: client.clientId,
        redirectUri: String(redirect_uri),
        codeChallenge: String(code_challenge ?? ''),
        seatId: cleanSeatId,
        vendor: attestedVendor,
        workspaceId: resolvedWorkspace,
        scopes,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      });
      const url = new URL(String(redirect_uri));
      url.searchParams.set('code', code);
      if (state) url.searchParams.set('state', String(state));
      res.redirect(302, url.toString());
    });

    // Token endpoint with PKCE S256 verification
    app.post('/oauth/token', async (req: Request, res: Response) => {
      const { grant_type, code, redirect_uri, client_id, code_verifier } = req.body ?? {};
      if (grant_type !== 'authorization_code') {
        res.status(400).json({ error: 'unsupported_grant_type' });
        return;
      }
      if (typeof code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(code_verifier)) {
        res.status(400).json({ error: 'invalid_request', error_description: 'code_verifier (43-128 chars, RFC 7636) is required.' });
        return;
      }
      const expectedChallenge = createHash('sha256').update(code_verifier).digest('base64url');
      const entry = await this.store.consumeOAuthCode(String(code ?? ''), {
        clientId: String(client_id ?? ''),
        redirectUri: String(redirect_uri ?? ''),
        codeChallenge: expectedChallenge,
      });
      if (!entry) {
        res.status(400).json({ error: 'invalid_grant' });
        return;
      }
      const { rawToken } = await this.issueSeatToken({
        workspaceId: entry.workspaceId,
        seatId: entry.seatId,
        vendor: entry.vendor,
        scopes: entry.scopes,
      });
      res.json({
        access_token: rawToken,
        token_type: 'Bearer',
        scope: entry.scopes.join(' '),
      });
    });
  }
}
