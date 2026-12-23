import React, { useEffect, useRef, useState } from 'react';
import type { HostedProviderSource, ModelVendor } from '@councilit/shared';
import { ArrowRight, KeyRound, ShieldCheck } from 'lucide-react';

export interface BootstrapCapabilities {
  needsBootstrap?: boolean;
  googleSignInEnabled?: boolean;
  magicLinkEnabled?: boolean;
  hostedProviders?: Record<ModelVendor, boolean>;
  hostedProviderSources?: Record<ModelVendor, HostedProviderSource>;
}

interface BootstrapStatusResponse {
  needsBootstrap: boolean;
  hasMasterSecret: boolean;
  authOptions: { googleSignInEnabled: boolean; magicLinkEnabled: boolean };
  hostedProviders: Record<ModelVendor, boolean>;
}

interface Props {
  capabilities: BootstrapCapabilities | null;
  onComplete: () => Promise<void> | void;
  onSwitchToSignIn: () => void;
}

const VENDORS: Array<{ id: ModelVendor; label: string }> = [
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'openai', label: 'OpenAI' },
  { id: 'google', label: 'Google' },
];

export const PROVIDER_SOURCE_LABELS: Record<HostedProviderSource, string> = {
  direct: 'Direct Key',
  vercel_ai_gateway: 'Vercel AI Gateway',
  openrouter: 'OpenRouter',
  none: 'Missing Key',
};

function describeBootstrapError(code?: string, status?: number): string {
  switch (code) {
    case 'invalid_bootstrap_secret':
      return 'Invalid bootstrap secret. Copy COUNCIL_MASTER_SECRET or COUNCIL_OWNER_KEY from your Railway service Variables tab.';
    case 'already_bootstrapped':
      return 'This Hub has already been claimed. Click "Already claimed? Sign in instead" below.';
    case 'invalid_email':
      return 'Please enter a valid owner email address.';
    case 'invalid_display_name':
      return 'Display name must be plain text.';
    case 'rate_limited':
      return 'Too many setup attempts. Wait a few minutes and try again.';
    case 'csrf_origin_mismatch':
      return 'Request blocked by origin check. Reload this page from your Hub URL and try again.';
    default:
      return code ? `Setup failed (${code}).` : `Setup failed (HTTP ${status ?? 'error'}).`;
  }
}

export function BootstrapWizard({ capabilities, onComplete, onSwitchToSignIn }: Props) {
  const [status, setStatus] = useState<BootstrapStatusResponse | null>(null);
  const [bootstrapSecret, setBootstrapSecret] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const ac = new AbortController();
    void fetch('/api/bootstrap/status', { credentials: 'include', signal: ac.signal })
      .then(async (res) => {
        if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) return;
        const data = (await res.json()) as BootstrapStatusResponse;
        if (mountedRef.current) setStatus(data);
      })
      .catch(() => { /* fallback to capabilities prop */ });
    return () => { mountedRef.current = false; ac.abort(); };
  }, []);

  const hostedProviders = status?.hostedProviders ?? capabilities?.hostedProviders ?? { anthropic: false, openai: false, google: false };
  const hostedSources = capabilities?.hostedProviderSources;
  const googleEnabled = status?.authOptions?.googleSignInEnabled ?? capabilities?.googleSignInEnabled ?? false;
  const magicEnabled = status?.authOptions?.magicLinkEnabled ?? capabilities?.magicLinkEnabled ?? false;
  const alreadyClaimed = status?.needsBootstrap === false;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const secret = bootstrapSecret.trim(), trimmedEmail = email.trim(), trimmedName = displayName.trim();
    if (!secret) { setError('Enter your deployment bootstrap secret.'); return; }
    if (!trimmedEmail) { setError('Enter your owner email address.'); return; }
    setBusy(true); setError(null);
    try {
      const res = await fetch('/api/bootstrap/claim', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bootstrapSecret: secret, email: trimmedEmail, ...(trimmedName ? { displayName: trimmedName } : {}) }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok) {
        if (mountedRef.current) setError(describeBootstrapError(body.error, res.status));
        return;
      }
      if (mountedRef.current) setBootstrapSecret('');
      await onComplete();
    } catch {
      if (mountedRef.current) setError('Unable to reach Council It Hub. Check that the server is running and try again.');
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <div className="auth-stage">
      <div className="card auth-card" style={{ maxWidth: 480 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 10 }}>
          <div className="brand-mark" style={{ fontSize: 22 }}><span className="brand-dot" />Council It</div>
          <span className="pill pill-accent"><ShieldCheck size={12} /> First-Run Setup</span>
        </div>

        <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 24, fontWeight: 500, letterSpacing: '-0.02em', margin: '0 0 8px', lineHeight: 1.2 }}>
          Welcome to Council It — Claim Hub Ownership
        </h1>
        <p style={{ margin: '0 0 18px', fontSize: 13.5, color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
          Copy <code className="code-inline">COUNCIL_MASTER_SECRET</code> or <code className="code-inline">COUNCIL_OWNER_KEY</code> from your Railway service Variables tab to claim admin ownership and start your session.
        </p>

        <div className="card-subtle" style={{ marginBottom: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase', color: 'var(--muted)' }}>
            Environment Readiness
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {VENDORS.map(({ id, label }) => {
              const src = hostedSources?.[id];
              const configured = src ? src !== 'none' : Boolean(hostedProviders[id]);
              const detail = src ? PROVIDER_SOURCE_LABELS[src] : configured ? 'Configured' : 'Missing Key';
              return <span key={id} className={`pill ${configured ? 'pill-ok' : 'pill-warn'}`}>{label}: {detail}</span>;
            })}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <span className={`pill ${googleEnabled ? 'pill-ok' : ''}`}>Google Sign-In: {googleEnabled ? 'Enabled' : 'Disabled'}</span>
            <span className={`pill ${magicEnabled ? 'pill-ok' : ''}`}>Email Magic Link: {magicEnabled ? 'Enabled' : 'Disabled'}</span>
            {status && <span className={`pill ${status.hasMasterSecret ? 'pill-ok' : 'pill-warn'}`}>{status.hasMasterSecret ? 'Master Secret Active' : 'Legacy Key Mode'}</span>}
          </div>
          {!googleEnabled && !magicEnabled && (
            <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.45 }}>
              Configure Google OAuth or <code className="code-inline">RESEND_API_KEY</code> (Email Magic Link) to sign back in after this session expires.
            </div>
          )}
        </div>

        {alreadyClaimed && (
          <div className="auth-alert auth-alert-error" role="alert" style={{ marginBottom: 14 }}>
            This Hub has already been claimed. Sign in with your owner account or token instead.
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)}>
          <label className="field-label">
            Bootstrap Secret
            <input type="password" className="input" required autoComplete="off" disabled={busy || alreadyClaimed} value={bootstrapSecret}
              onChange={(e) => { setBootstrapSecret(e.target.value); if (error) setError(null); }}
              placeholder="Paste COUNCIL_MASTER_SECRET or COUNCIL_OWNER_KEY" />
          </label>
          <label className="field-label">
            Owner Email
            <input type="email" className="input" required autoComplete="email" disabled={busy || alreadyClaimed} value={email}
              onChange={(e) => { setEmail(e.target.value); if (error) setError(null); }}
              placeholder="you@example.com" />
          </label>
          <label className="field-label" style={{ marginBottom: 14 }}>
            Display Name <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span>
            <input type="text" className="input" autoComplete="name" disabled={busy || alreadyClaimed} value={displayName}
              onChange={(e) => setDisplayName(e.target.value)} placeholder="Your name" />
          </label>

          {error && <div className="auth-alert auth-alert-error" role="alert" style={{ marginBottom: 14 }}>{error}</div>}

          <button type="submit" className="btn btn-primary" style={{ width: '100%', padding: '10px 14px', marginBottom: 8 }}
            disabled={busy || alreadyClaimed || !bootstrapSecret.trim() || !email.trim()}>
            <KeyRound size={14} /> {busy ? 'Claiming Hub Ownership...' : 'Claim Hub Ownership'} {!busy && <ArrowRight size={14} />}
          </button>
        </form>

        <button type="button" className="btn btn-ghost" style={{ width: '100%' }} disabled={busy} onClick={onSwitchToSignIn}>
          Already claimed? Sign in instead
        </button>
      </div>
    </div>
  );
}
