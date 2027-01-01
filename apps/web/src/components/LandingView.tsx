import React, { useEffect, useState } from 'react';
import { ArrowRight, CheckCircle2, Mail, ShieldCheck, Sparkles } from 'lucide-react';

export const PENDING_DRAFT_STORAGE_KEY = 'councilit_pending_draft';
export const PENDING_INVITE_STORAGE_KEY = 'councilit_pending_invite';
export const INVITE_CODE_FORMAT_RE = /^ci_inv_[A-Za-z0-9_-]{16,128}$/;

export interface InvitePreview {
  valid: boolean;
  label?: string;
  maxCouncils?: number;
  creditCapUsd?: number;
  remainingUses?: number;
}

const LANDING_EXAMPLES = [
  {
    label: 'Buy vs. lease a car',
    prompt: 'Should I buy a certified pre-owned hybrid SUV or lease a new electric SUV over the next 4 years? Compare total cost, reliability, and resale risk.',
  },
  {
    label: 'Evaluate a job offer',
    prompt: 'Help me weigh a senior role at an early-stage startup (lower salary, meaningful equity) against a stable big-tech offer. What blind spots should I check before deciding?',
  },
  {
    label: 'Plan a major home project',
    prompt: 'We have a $45,000 budget to renovate either our kitchen or finish the basement first. Compare lifestyle impact, resale value, and hidden cost overruns.',
  },
];

interface Props {
  googleSignInEnabled: boolean;
  magicLinkEnabled: boolean;
  needsBootstrap: boolean;
  inviteCode: string;
  invitePreview: InvitePreview | null;
  magicEmail: string;
  magicBusy: boolean;
  magicNotice: { text: string; ok: boolean } | null;
  ownerKey: string;
  showKeyLogin: boolean;
  onMagicEmailChange: (v: string) => void;
  onMagicSubmit: (e: React.FormEvent) => void;
  onOwnerKeyChange: (v: string) => void;
  onToggleKeyLogin: () => void;
  onOpenBootstrap: () => void;
}

export function LandingView(props: Props) {
  const [draft, setDraft] = useState<string>(() => {
    try { return sessionStorage.getItem(PENDING_DRAFT_STORAGE_KEY) ?? ''; } catch { return ''; }
  });

  useEffect(() => {
    try {
      const clean = draft.trim();
      if (clean) sessionStorage.setItem(PENDING_DRAFT_STORAGE_KEY, clean);
      else sessionStorage.removeItem(PENDING_DRAFT_STORAGE_KEY);
    } catch { /* ignore storage errors */ }
  }, [draft]);

  const validInvite = INVITE_CODE_FORMAT_RE.test(props.inviteCode) ? props.inviteCode : '';
  const googleStartHref = validInvite
    ? `/auth/google/start?invite=${encodeURIComponent(validInvite)}`
    : '/auth/google/start';
  const hasPasswordlessAuth = props.googleSignInEnabled || props.magicLinkEnabled;

  return (
    <div className="auth-stage" style={{ padding: '28px 16px' }}>
      <div className="card auth-card" style={{ maxWidth: 680, width: '100%', padding: '30px 28px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
          <div className="brand-mark" style={{ fontSize: 22 }}>
            <span className="brand-dot" />
            Council It
          </div>
          <a href="/demo" className="btn btn-ghost btn-sm" style={{ textDecoration: 'none' }}>
            <Sparkles size={13} />
            Explore live examples →
          </a>
        </div>

        <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 'clamp(24px, 4vw, 32px)', lineHeight: 1.2, margin: '0 0 10px', fontWeight: 600 }}>
          Get independent second opinions before you decide.
        </h1>
        <p style={{ margin: '0 0 18px', fontSize: 14.5, lineHeight: 1.55, color: 'var(--ink-secondary)' }}>
          Ask a real question. Independent AI models think privately first, challenge each other&apos;s blind spots, and deliver one clear recommendation you can refine and save.
        </p>

        {validInvite && props.invitePreview?.valid && (
          <div className="auth-alert auth-alert-ok" role="status" style={{ marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
            <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
            <span>
              <strong>Beta Invite Active</strong>
              {props.invitePreview.label ? ` · ${props.invitePreview.label}` : ''} — includes{' '}
              <strong>{props.invitePreview.maxCouncils ?? 20} free councils</strong> in your own private workspace.
            </span>
          </div>
        )}
        {validInvite && props.invitePreview && !props.invitePreview.valid && (
          <div className="auth-alert auth-alert-error" role="alert" style={{ marginBottom: 16 }}>
            This invite link has expired or reached its limit. If you already have an account, sign in below.
          </div>
        )}

        <div className="card-subtle" style={{ marginBottom: 20, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label className="field-label" style={{ marginBottom: 0 }}>
            What decision are you weighing? (optional — saved while you sign in)
            <textarea
              className="textarea"
              rows={3}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="e.g. Should I buy or lease my next car, or take a startup offer over big tech?"
              style={{ marginTop: 6, fontSize: 14 }}
            />
          </label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Try an example:</span>
            {LANDING_EXAMPLES.map((ex) => (
              <button
                key={ex.label}
                type="button"
                className="pill"
                style={{ cursor: 'pointer', background: 'var(--surface)', border: '1px solid var(--border)', fontSize: 11.5 }}
                onClick={() => setDraft(ex.prompt)}
              >
                {ex.label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {props.googleSignInEnabled && (
            <a href={googleStartHref} className="btn btn-primary" style={{ width: '100%', justifyContent: 'center', padding: '11px 16px', fontSize: 14.5, textDecoration: 'none' }}>
              {draft.trim() ? 'Continue with Google to Ask the Council' : 'Continue with Google'}
              <ArrowRight size={15} />
            </a>
          )}

          {props.magicLinkEnabled && (
            <>
              {props.googleSignInEnabled && <div className="auth-divider"><span>or sign in by email</span></div>}
              <form onSubmit={props.onMagicSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    type="email"
                    className="input"
                    aria-label="Email address"
                    required
                    autoComplete="email"
                    disabled={props.magicBusy}
                    value={props.magicEmail}
                    onChange={(e) => props.onMagicEmailChange(e.target.value)}
                    placeholder="you@example.com"
                    style={{ flex: '1 1 220px' }}
                  />
                  <button
                    type="submit"
                    className={`btn ${props.googleSignInEnabled ? '' : 'btn-primary'}`}
                    style={{ padding: '9px 16px' }}
                    disabled={props.magicBusy || !props.magicEmail.trim()}
                  >
                    <Mail size={14} />
                    {props.magicBusy ? 'Sending...' : 'Email sign-in link'}
                  </button>
                </div>
                {props.magicNotice && (
                  <div className={`auth-alert ${props.magicNotice.ok ? 'auth-alert-ok' : 'auth-alert-error'}`} role={props.magicNotice.ok ? 'status' : 'alert'}>
                    {props.magicNotice.text}
                  </div>
                )}
              </form>
            </>
          )}
        </div>

        <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 12, color: 'var(--muted)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <ShieldCheck size={13} style={{ color: 'var(--ok)' }} />
            Private isolated workspace · Zero API key setup
          </span>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            {props.needsBootstrap && (
              <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '2px 6px', fontSize: 11.5 }} onClick={props.onOpenBootstrap}>
                Owner Setup
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '2px 6px', fontSize: 11.5 }} onClick={props.onToggleKeyLogin}>
              {props.showKeyLogin ? 'Hide Admin Token' : 'Admin / CLI token'}
            </button>
          </div>
        </div>

        {(props.showKeyLogin || !hasPasswordlessAuth) && (
          <div style={{ marginTop: 12 }}>
            <label className="field-label" style={{ marginBottom: 0 }}>
              Owner Token
              <input
                type="password"
                className="input"
                value={props.ownerKey}
                onChange={(e) => props.onOwnerKeyChange(e.target.value)}
                placeholder="Paste Owner Token (or legacy COUNCIL_OWNER_KEY)"
              />
            </label>
          </div>
        )}
      </div>
    </div>
  );
}
