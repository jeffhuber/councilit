import type { Express, Request, Response } from 'express';
import type { HubAuthService } from '../auth.js';
import type { CouncilStore } from '../store.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CLAIM_WINDOW_MS = 15 * 60 * 1000, CLAIM_MAX_PER_IP = 20, CLAIM_MAX_TRACKED = 1000;

export interface BootstrapRouteDeps {
  auth: HubAuthService; store: CouncilStore; hasMasterSecret: boolean;
  verifyBootstrapSecret: (candidate: string) => boolean;
  isMagicLinkEnabled: () => boolean;
  getHostedProviders: () => { anthropic: boolean; openai: boolean; google: boolean };
}

export function mountBootstrapRoutes(app: Express, deps: BootstrapRouteDeps): void {
  const { auth, store, hasMasterSecret, verifyBootstrapSecret, isMagicLinkEnabled, getHostedProviders } = deps;
  const ipAttempts = new Map<string, number[]>();
  const allowClaim = (ip: string): boolean => {
    const now = Date.now(), cutoff = now - CLAIM_WINDOW_MS;
    if (ipAttempts.size >= CLAIM_MAX_TRACKED) {
      for (const [k, list] of ipAttempts.entries()) { const f = list.filter((t) => t > cutoff); if (f.length === 0) ipAttempts.delete(k); else ipAttempts.set(k, f); }
      if (!ipAttempts.has(ip) && ipAttempts.size >= CLAIM_MAX_TRACKED) return false;
    }
    const recent = (ipAttempts.get(ip) ?? []).filter((t) => t > cutoff);
    if (recent.length >= CLAIM_MAX_PER_IP) { ipAttempts.set(ip, recent); return false; }
    recent.push(now); ipAttempts.set(ip, recent); return true;
  };

  app.get('/api/bootstrap/status', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      needsBootstrap: await auth.needsBootstrap(), hasMasterSecret,
      authOptions: { googleSignInEnabled: auth.isGoogleSignInEnabled(), magicLinkEnabled: isMagicLinkEnabled() },
      hostedProviders: getHostedProviders(),
    });
  });

  app.post('/api/bootstrap/claim', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!auth.isAllowedCsrfOrigin(req)) { res.status(403).json({ error: 'csrf_origin_mismatch' }); return; }
    if (!(await auth.needsBootstrap())) { res.status(409).json({ error: 'already_bootstrapped' }); return; }
    if (!allowClaim(req.ip || req.socket.remoteAddress || 'unknown')) { res.status(429).json({ error: 'rate_limited' }); return; }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const authHdr = req.headers.authorization;
    const candidate = (typeof body.bootstrapSecret === 'string' ? body.bootstrapSecret.trim() : '') || (authHdr?.startsWith('Bearer ') ? authHdr.slice(7).trim() : '');
    if (!verifyBootstrapSecret(candidate)) { res.status(403).json({ error: 'invalid_bootstrap_secret' }); return; }
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) { res.status(400).json({ error: 'invalid_email' }); return; }
    if (body.displayName !== undefined && typeof body.displayName !== 'string') { res.status(400).json({ error: 'invalid_display_name' }); return; }
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 120) : '';
    const state = await store.completeBootstrapOnce({ ownerEmail: email, ownerName: displayName });
    if (!state) { res.status(409).json({ error: 'already_bootstrapped' }); return; }
    const user = await auth.createSessionForUser(req, res, { email: state.ownerEmail, name: state.ownerName || state.ownerEmail, allowedWorkspaces: ['personal', 'family', 'triatomic'], isAdmin: true, authMethod: 'bootstrap' });
    res.status(200).json({ ok: true, user, bootstrappedAt: state.bootstrappedAt });
  });
}
