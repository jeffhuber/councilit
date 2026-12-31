import { randomBytes, randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { escapeHtml, hashToken, type HubAuthService, type WarRoomUser } from '../auth.js';
import type { BetaInviteRecord, CouncilStore } from '../store.js';

export const DEFAULT_INVITE_MAX_COUNCILS = 20;
export const DEFAULT_INVITE_CREDIT_CAP_USD = 20.0;
export const DEFAULT_INVITE_PER_COUNCIL_CAP_USD = 2.0;

const INVITE_CODE_RE = /^ci_inv_[A-Za-z0-9_-]{16,128}$/;
const PREVIEW_WINDOW_MS = 10 * 60 * 1000, PREVIEW_MAX_PER_IP = 30, PREVIEW_MAX_TRACKED_IPS = 5000;

export interface InviteRouteDeps {
  auth: HubAuthService;
  store: CouncilStore;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  isMagicLinkEnabled?: () => boolean;
}

export const isValidInviteCodeFormat = (raw: unknown): raw is string =>
  typeof raw === 'string' && INVITE_CODE_RE.test(raw.trim());

const toPublicInvite = (inv: BetaInviteRecord) => ({
  id: inv.id, label: inv.label, maxUses: inv.maxUses, usedCount: inv.usedCount,
  maxCouncils: inv.maxCouncils, creditCapUsd: inv.creditCapUsd, perCouncilCapUsd: inv.perCouncilCapUsd,
  createdBy: inv.createdBy, expiresAt: inv.expiresAt, revokedAt: inv.revokedAt, createdAt: inv.createdAt,
});

const joinHtmlPage = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,-apple-system,sans-serif;max-width:440px;margin:64px auto;padding:24px;color:#0f172a;background:#f8fafc;"><div style="background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px;">${body}</div></body></html>`;

export function mountInviteRoutes(app: Express, { auth, store, requireWarRoomUser, isMagicLinkEnabled }: InviteRouteDeps): void {
  const previewHits = new Map<string, number[]>();

  const requireAdminUser = async (req: Request, res: Response, isMutation = false): Promise<WarRoomUser | null> => {
    const user = await requireWarRoomUser(req, res, isMutation);
    if (!user) return null;
    if (!(await auth.isHubAdminUser(user))) { res.status(403).json({ error: 'admin_required' }); return null; }
    return user;
  };

  const allowPreviewIp = (ip: string): boolean => {
    const now = Date.now(), cutoff = now - PREVIEW_WINDOW_MS;
    if (previewHits.size >= PREVIEW_MAX_TRACKED_IPS) {
      for (const [k, list] of previewHits.entries()) {
        const fresh = list.filter((t) => t > cutoff);
        if (fresh.length === 0) previewHits.delete(k); else previewHits.set(k, fresh);
      }
      if (!previewHits.has(ip) && previewHits.size >= PREVIEW_MAX_TRACKED_IPS) return false;
    }
    const recent = (previewHits.get(ip) ?? []).filter((t) => t > cutoff);
    if (recent.length >= PREVIEW_MAX_PER_IP) { previewHits.set(ip, recent); return false; }
    recent.push(now); previewHits.set(ip, recent); return true;
  };

  app.get('/join/:code', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (!allowPreviewIp(req.ip || req.socket.remoteAddress || 'unknown')) { res.status(429).type('html').send(joinHtmlPage('Too Many Requests', '<h2>Too many requests</h2><p>Please wait a few minutes and try again.</p>')); return; }
    const code = String(req.params.code ?? '').trim();
    const invite = auth.getSignupMode() !== 'allowlist' && !(await auth.needsBootstrap()) && isValidInviteCodeFormat(code)
      ? await store.findActiveBetaInviteByCodeHash(hashToken(code))
      : null;
    if (!invite) {
      res.status(404).type('html').send(joinHtmlPage('Invite Unavailable', '<h2 style="margin:0 0 8px;">Invite link unavailable</h2><p style="color:#475569;font-size:14px;">This invite link has expired, been used, or been revoked.</p><p><a href="/" style="color:#0f172a;font-weight:600;">Go to Council It</a></p>'));
      return;
    }
    const googleBtn = auth.isGoogleSignInEnabled()
      ? `<a href="/auth/google/start?invite=${encodeURIComponent(code)}" style="display:block;text-align:center;padding:12px 18px;background:#0f172a;color:#fff;text-decoration:none;border-radius:10px;font-weight:600;margin-bottom:14px;">Continue with Google</a>`
      : '';
    const magicForm = isMagicLinkEnabled?.()
      ? `<form method="POST" action="/auth/magic/request" style="display:grid;gap:10px;"><input type="hidden" name="inviteCode" value="${escapeHtml(code)}" /><input type="email" name="email" required placeholder="you@example.com" style="padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:14px;" /><button type="submit" style="padding:11px 16px;background:#f1f5f9;color:#0f172a;border:1px solid #cbd5e1;border-radius:10px;font-weight:600;cursor:pointer;">Email me a sign-in link</button></form>`
      : '';
    const badge = invite.label ? `<p style="margin:0 0 6px;font-size:12px;font-weight:600;color:#4f46e5;">${escapeHtml(invite.label)}</p>` : '';
    res.status(200).type('html').send(joinHtmlPage('Join Council It', `${badge}<h1 style="margin:0 0 10px;font-size:22px;">You're invited to Council It</h1><p style="color:#475569;font-size:14px;line-height:1.5;margin:0 0 20px;">Ask any decision question and get independent perspectives from multiple AI models in your own private workspace. Includes <strong>${invite.maxCouncils} free councils</strong> &mdash; no API keys or setup required.</p>${googleBtn}${magicForm}`));
  });

  app.get('/api/invites/preview', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!allowPreviewIp(req.ip || req.socket.remoteAddress || 'unknown')) { res.status(429).json({ error: 'rate_limited' }); return; }
    if (auth.getSignupMode() === 'allowlist' || (await auth.needsBootstrap())) { res.json({ valid: false }); return; }
    const rawCode = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    const invite = isValidInviteCodeFormat(rawCode) ? await store.findActiveBetaInviteByCodeHash(hashToken(rawCode)) : null;
    if (!invite) { res.json({ valid: false }); return; }
    res.json({
      valid: true, label: invite.label, maxCouncils: invite.maxCouncils, creditCapUsd: invite.creditCapUsd,
      perCouncilCapUsd: invite.perCouncilCapUsd, remainingUses: Math.max(0, invite.maxUses - invite.usedCount), expiresAt: invite.expiresAt,
    });
  });

  app.get('/api/admin/invites', async (req: Request, res: Response) => {
    if (!(await requireAdminUser(req, res))) return;
    res.json({ signupMode: auth.getSignupMode(), invites: (await store.listBetaInvites()).map(toPublicInvite) });
  });

  app.post('/api/admin/invites', async (req: Request, res: Response) => {
    const admin = await requireAdminUser(req, res, true);
    if (!admin) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 120) : '';
    const maxUses = body.maxUses === undefined ? 1 : Number(body.maxUses);
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 500) { res.status(400).json({ error: 'invalid_max_uses' }); return; }
    const maxCouncils = body.maxCouncils === undefined ? DEFAULT_INVITE_MAX_COUNCILS : Number(body.maxCouncils);
    if (!Number.isInteger(maxCouncils) || maxCouncils < 1 || maxCouncils > 1000) { res.status(400).json({ error: 'invalid_max_councils' }); return; }
    const creditCapUsd = body.creditCapUsd === undefined ? DEFAULT_INVITE_CREDIT_CAP_USD : Number(body.creditCapUsd);
    if (!Number.isFinite(creditCapUsd) || creditCapUsd < 0 || creditCapUsd > 500) { res.status(400).json({ error: 'invalid_credit_cap_usd' }); return; }
    const perCouncilCapUsd = body.perCouncilCapUsd === undefined ? DEFAULT_INVITE_PER_COUNCIL_CAP_USD : Number(body.perCouncilCapUsd);
    if (!Number.isFinite(perCouncilCapUsd) || perCouncilCapUsd < 0 || perCouncilCapUsd > 20) { res.status(400).json({ error: 'invalid_per_council_cap_usd' }); return; }
    let expiresAt: string | null = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    if (body.expiresInDays === null) {
      expiresAt = null;
    } else if (body.expiresInDays !== undefined) {
      const days = Number(body.expiresInDays);
      if (!Number.isFinite(days) || days <= 0 || days > 365) { res.status(400).json({ error: 'invalid_expires_in_days' }); return; }
      expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    }
    const rawCode = `ci_inv_${randomBytes(24).toString('base64url')}`, now = new Date().toISOString();
    const record: BetaInviteRecord = {
      id: `inv_${randomUUID().slice(0, 8)}`, codeHash: hashToken(rawCode), label, maxUses, usedCount: 0,
      maxCouncils, creditCapUsd, perCouncilCapUsd, createdBy: admin.email || admin.actorId, expiresAt, revokedAt: null, createdAt: now,
    };
    await store.createBetaInvite(record);
    res.status(201).json({
      invite: toPublicInvite(record), code: rawCode,
      joinUrl: `${auth.getWarRoomBaseUrl()}/join/${encodeURIComponent(rawCode)}`,
    });
  });

  app.delete('/api/admin/invites/:id', async (req: Request, res: Response) => {
    if (!(await requireAdminUser(req, res, true))) return;
    const id = String(req.params.id ?? '').trim();
    if (!/^inv_[a-zA-Z0-9_-]{4,32}$/.test(id)) { res.status(400).json({ error: 'invalid_invite_id' }); return; }
    if (!(await store.revokeBetaInvite(id))) { res.status(404).json({ error: 'not_found' }); return; }
    res.json({ ok: true, id });
  });
}
