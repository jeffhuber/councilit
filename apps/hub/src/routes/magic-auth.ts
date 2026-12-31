import { randomBytes } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import { escapeHtml, hashToken, type HubAuthService } from '../auth.js';
import { resolveMailFromAddress } from '../mail.js';
import type { CouncilStore } from '../store.js';
import { isValidInviteCodeFormat } from './invites.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/, TOKEN_RE = /^[A-Za-z0-9_-]{16,256}$/;
const DEFAULT_TTL_MS = 15 * 60 * 1000, MAX_TRACKED_KEYS = 2000;
const GENERIC_SENT_MSG = 'If this email has workspace access, a sign-in link has been sent.';

export interface MagicLinkEmailPayload { to: string; from: string; subject: string; html: string; text: string; verifyUrl: string; token: string; }
export type MagicLinkSender = (payload: MagicLinkEmailPayload) => Promise<void>;
export interface MagicAuthOptions {
  resendApiKey?: string; fromAddress?: string; magicLinkSender?: MagicLinkSender; fetchImpl?: typeof fetch;
  tokenTtlMs?: number; maxPerEmailPerWindow?: number; maxPerIpPerWindow?: number; rateWindowMs?: number;
}
export interface MagicAuthRouteDeps { auth: HubAuthService; store: CouncilStore; publicBaseUrl: string; options?: MagicAuthOptions; }

const resolveResendKey = (o?: MagicAuthOptions) => (o?.resendApiKey !== undefined ? o.resendApiKey : process.env.RESEND_API_KEY ?? '').trim();
export const isMagicLinkConfigured = (o?: MagicAuthOptions) => Boolean(o?.magicLinkSender || resolveResendKey(o));
const htmlPage = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,-apple-system,sans-serif;max-width:440px;margin:64px auto;padding:24px;color:#0f172a;">${body}</body></html>`;

export function mountMagicAuthRoutes(app: Express, deps: MagicAuthRouteDeps): { isEnabled: () => boolean } {
  const { auth, store, publicBaseUrl, options } = deps;
  const cleanBaseUrl = publicBaseUrl.replace(/\/+$/, ''), fetchFn = options?.fetchImpl ?? fetch;
  const tokenTtlMs = options?.tokenTtlMs ?? DEFAULT_TTL_MS, rateWindowMs = options?.rateWindowMs ?? DEFAULT_TTL_MS;
  const maxPerEmail = options?.maxPerEmailPerWindow ?? 5, maxPerIp = options?.maxPerIpPerWindow ?? 15;
  const emailHits = new Map<string, number[]>(), ipHits = new Map<string, number[]>();
  const isEnabled = () => isMagicLinkConfigured(options);

  const checkWindow = (map: Map<string, number[]>, key: string, limit: number, now: number): number[] | null => {
    const cutoff = now - rateWindowMs;
    if (map.size >= MAX_TRACKED_KEYS) {
      for (const [k, list] of map.entries()) { const f = list.filter((t) => t > cutoff); if (f.length === 0) map.delete(k); else map.set(k, f); }
      if (!map.has(key) && map.size >= MAX_TRACKED_KEYS) return null;
    }
    const recent = (map.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= limit) { map.set(key, recent); return null; }
    return recent;
  };

  const sendMagicEmail: MagicLinkSender = async (p) => {
    if (options?.magicLinkSender) { await options.magicLinkSender(p); return; }
    const resp = await fetchFn('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${resolveResendKey(options)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: p.from, to: [p.to], subject: p.subject, html: p.html, text: p.text }),
    });
    if (!resp.ok) throw new Error(`Resend API error (${resp.status})`);
  };

  const wantsHtml = (req: Request) => String(req.headers.accept ?? '').includes('text/html') && !String(req.headers.accept ?? '').includes('application/json');
  const sendMagicSent = (req: Request, res: Response) => {
    if (wantsHtml(req)) {
      res.status(200).type('html').send(htmlPage('Check Your Email', `<h2 style="margin:0 0 10px;">Check your email</h2><p style="color:#475569;font-size:14px;line-height:1.5;">${escapeHtml(GENERIC_SENT_MSG)}</p><p><a href="/">Back to Council It</a></p>`));
      return;
    }
    res.status(200).json({ ok: true, message: GENERIC_SENT_MSG });
  };

  app.post('/auth/magic/request', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!auth.isAllowedCsrfOrigin(req)) { res.status(403).json({ error: 'csrf_origin_mismatch' }); return; }
    if (!isEnabled()) { res.status(503).json({ error: 'magic_link_not_configured' }); return; }
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) { res.status(400).json({ error: 'invalid_email' }); return; }
    const ip = req.ip || req.socket.remoteAddress || 'unknown', now = Date.now();
    const recentIp = checkWindow(ipHits, ip, maxPerIp, now), recentEmail = recentIp ? checkWindow(emailHits, email, maxPerEmail, now) : null;
    if (!recentIp || !recentEmail) { res.status(429).json({ error: 'rate_limited' }); return; }
    recentIp.push(now); ipHits.set(ip, recentIp); recentEmail.push(now); emailHits.set(email, recentEmail);
    const access = await auth.resolveUserAccess(email);
    const rawInvite = typeof req.body?.inviteCode === 'string' ? req.body.inviteCode.trim() : '';
    const inviteCodeHash = isValidInviteCodeFormat(rawInvite) ? hashToken(rawInvite) : null;
    if (!access || access.allowedWorkspaces.length === 0) {
      const [existingDb, existingQuota] = await Promise.all([store.getUserAccess(email), store.getUserQuota(email)]);
      const isRevoked = Boolean((existingDb && existingDb.allowedWorkspaces.length === 0) || existingQuota);
      if (isRevoked || !(await auth.canProvisionNewUser(inviteCodeHash))) {
        sendMagicSent(req, res);
        return;
      }
    }
    const rawToken = randomBytes(32).toString('base64url');
    await store.saveMagicLinkToken({
      tokenHash: hashToken(rawToken), email, purpose: 'login',
      inviteCodeHash: !access || access.allowedWorkspaces.length === 0 ? inviteCodeHash : null,
      expiresAt: new Date(now + tokenTtlMs).toISOString(), createdAt: new Date(now).toISOString(),
    });
    const from = resolveMailFromAddress(options?.fromAddress, process.env.MAGIC_LINK_FROM_ADDRESS, process.env.MAIL_FROM_ADDRESS);
    const verifyUrl = `${cleanBaseUrl}/auth/magic/verify?token=${encodeURIComponent(rawToken)}`;
    const html = `<p>Click below to sign in to <strong>Council It</strong>. This single-use link expires in 15 minutes.</p><p><a href="${escapeHtml(verifyUrl)}" style="display:inline-block;padding:10px 18px;background:#0f172a;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Sign in to Council It</a></p><p style="color:#64748b;font-size:12px;">Or copy this URL: ${escapeHtml(verifyUrl)}</p>`;
    const text = `Sign in to Council It (expires in 15 minutes, single-use):\n\n${verifyUrl}\n`;
    try { await sendMagicEmail({ to: email, from, subject: 'Sign in to Council It', html, text, verifyUrl, token: rawToken }); }
    catch (err) { console.error('[councilit-hub] magic link delivery failed:', err instanceof Error ? err.message : err); }
    sendMagicSent(req, res);
  });

  const magicVerifyCookie = (val: string, maxAge: number, secure: boolean) =>
    [`ci_magic_verify=${encodeURIComponent(val)}`, 'Path=/auth/magic/verify', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`, ...(secure ? ['Secure'] : [])].join('; ');
  const readVerifyCookie = (hdr: string | undefined): string => {
    for (const part of (hdr ?? '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === 'ci_magic_verify') {
        try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return part.slice(i + 1).trim(); }
      }
    }
    return '';
  };

  app.get('/auth/magic/verify', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    if (!TOKEN_RE.test(token)) { res.status(400).type('html').send(htmlPage('Invalid Sign-In Link', '<h2>Invalid Sign-In Link</h2><p>This sign-in link is malformed or incomplete.</p><p><a href="/">Back to Council It</a></p>')); return; }
    res.setHeader('Set-Cookie', magicVerifyCookie(hashToken(token), Math.ceil(tokenTtlMs / 1000), auth.getRequestOrigin(req).startsWith('https://')));
    res.status(200).type('html').send(htmlPage('Sign in to Council It', `<h2 style="margin:0 0 12px;">Sign in to Council It</h2><p style="color:#475569;font-size:14px;line-height:1.5;margin:0 0 20px;">Click below to complete sign-in. This single-use link expires after 15 minutes.</p><form method="POST" action="/auth/magic/verify"><input type="hidden" name="token" value="${escapeHtml(token)}" /><button type="submit" style="width:100%;padding:12px 18px;background:#0f172a;color:#fff;border:0;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer;">Sign in to Council It</button></form>`));
  });

  app.post('/auth/magic/verify', express.urlencoded({ extended: false }), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    const wantsJson = Boolean(req.is('application/json')) || (req.get('accept') ?? '').includes('application/json');
    const sendErr = (status: number, code: string, heading: string, msg: string) => {
      if (wantsJson) { res.status(status).json({ error: code }); return; }
      res.status(status).type('html').send(htmlPage(heading, `<h2>${escapeHtml(heading)}</h2><p>${escapeHtml(msg)}</p><p><a href="/">Back to Council It</a></p>`));
    };
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const tokenHash = TOKEN_RE.test(token) ? hashToken(token) : '';
    const fetchSite = (req.get('sec-fetch-site') ?? '').trim().toLowerCase();
    const originHdr = (req.get('origin') ?? '').trim().toLowerCase();
    const originOk = fetchSite !== 'cross-site' && (
      originHdr === 'null'
        ? fetchSite === 'same-origin' || (Boolean(tokenHash) && readVerifyCookie(req.headers.cookie) === tokenHash)
        : auth.isAllowedCsrfOrigin(req)
    );
    if (!originOk) { sendErr(403, 'csrf_origin_mismatch', 'Sign-In Blocked', 'Cross-origin sign-in request rejected.'); return; }
    const record = tokenHash ? await store.consumeMagicLinkToken(tokenHash) : null;
    if (!record) { sendErr(400, 'invalid_or_expired_token', 'Invalid or Expired Link', 'This sign-in link is invalid, expired, or already used.'); return; }
    let access = await auth.resolveUserAccess(record.email);
    if (!access || access.allowedWorkspaces.length === 0) {
      access = await auth.provisionNewUserIfAllowed(record.email, '', record.inviteCodeHash);
    }
    if (!access || access.allowedWorkspaces.length === 0) { sendErr(403, 'access_revoked', 'Access Disabled', 'Your invite is no longer valid or your workspace access has been revoked.'); return; }
    const dbUser = await store.getUserAccess(record.email);
    const clearVerify = magicVerifyCookie('', 0, auth.getRequestOrigin(req).startsWith('https://'));
    const user = await auth.createSessionForUser(req, res, { email: record.email, name: dbUser?.displayName || record.email, allowedWorkspaces: access.allowedWorkspaces, finalizeWorkspaces: access.finalizeWorkspaces, isAdmin: access.isAdmin, authMethod: 'magic_link', extraCookies: [clearVerify] });
    if (wantsJson) { res.status(200).json({ ok: true, user }); return; }
    res.redirect(303, '/');
  });
  return { isEnabled };
}
