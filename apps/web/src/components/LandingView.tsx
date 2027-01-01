import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, FileText, Image, Mail, ShieldCheck, Sparkles, Upload, X } from 'lucide-react';
import { LandingSamplePlayback } from './LandingSamplePlayback';

export const PENDING_DRAFT_STORAGE_KEY = 'councilit_pending_draft';
export const PENDING_INVITE_STORAGE_KEY = 'councilit_pending_invite';
export const PENDING_EVIDENCE_STORAGE_KEY = 'councilit_pending_evidence';
export const INVITE_CODE_FORMAT_RE = /^ci_inv_[A-Za-z0-9_-]{16,128}$/;
export const MAX_STAGED_EVIDENCE_FILES = 10;
export const MAX_STAGED_EVIDENCE_BYTES = 50 * 1024 * 1024;
export const EVIDENCE_ACCEPT_ATTR = '.jpg,.jpeg,.png,.webp,.pdf,.txt,.md,.csv,.json';

export interface StagedEvidenceMeta {
  name: string;
  sizeBytes: number;
  mimeType: string;
  note: string;
}

const ALLOWED_EXT_MIMES: Record<string, readonly string[]> = {
  '.jpg': ['image/jpeg'], '.jpeg': ['image/jpeg'], '.png': ['image/png'], '.webp': ['image/webp'],
  '.pdf': ['application/pdf'], '.txt': ['text/plain'],
  '.md': ['text/markdown', 'text/plain', 'text/x-markdown', 'application/octet-stream'],
  '.csv': ['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain'],
  '.json': ['application/json', 'text/json', 'text/plain'],
};

export function validateStagedFile(
  file: { name: string; size: number; type?: string },
): { ok: true; item: StagedEvidenceMeta } | { ok: false; error: string } {
  const base = (file.name.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 180);
  const dot = base.lastIndexOf('.');
  const allowedMimes = dot > 0 ? ALLOWED_EXT_MIMES[base.slice(dot).toLowerCase()] : undefined;
  if (!base || !allowedMimes) {
    return { ok: false, error: `"${base || 'File'}" is unsupported. Use JPG, PNG, WebP, PDF, TXT, MD, CSV, or JSON.` };
  }
  const rawMime = (file.type ?? '').split(';')[0].trim().toLowerCase();
  if (rawMime && !allowedMimes.includes(rawMime)) {
    return { ok: false, error: `"${base}" has an unsupported content type (${rawMime}).` };
  }
  const sizeBytes = Number.isFinite(file.size) ? Math.trunc(file.size) : 0;
  if (sizeBytes <= 0) return { ok: false, error: `"${base}" is empty and cannot be staged.` };
  if (sizeBytes > MAX_STAGED_EVIDENCE_BYTES) return { ok: false, error: `"${base}" exceeds the 50 MB limit.` };
  return { ok: true, item: { name: base, sizeBytes, mimeType: rawMime || allowedMimes[0], note: '' } };
}

export function mergeStagedEvidence(
  existing: readonly StagedEvidenceMeta[],
  incoming: ReadonlyArray<{ name: string; size: number; type?: string }>,
): { items: StagedEvidenceMeta[]; error: string | null } {
  const items = [...existing];
  const seen = new Set(items.map((f) => `${f.name.toLowerCase()}|${f.sizeBytes}|${f.mimeType}`));
  let error: string | null = null;
  for (const file of incoming) {
    const res = validateStagedFile(file);
    if (!res.ok) { if (!error) error = res.error; continue; }
    const key = `${res.item.name.toLowerCase()}|${res.item.sizeBytes}|${res.item.mimeType}`;
    if (seen.has(key)) continue;
    if (items.length >= MAX_STAGED_EVIDENCE_FILES) {
      if (!error) error = `Up to ${MAX_STAGED_EVIDENCE_FILES} files can be staged before sign-in.`;
      break;
    }
    seen.add(key);
    items.push(res.item);
  }
  return { items, error };
}

export function parseStagedEvidence(raw: string | null): StagedEvidenceMeta[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: StagedEvidenceMeta[] = [];
    for (const entry of parsed) {
      if (out.length >= MAX_STAGED_EVIDENCE_FILES || !entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.name !== 'string' || typeof rec.sizeBytes !== 'number' || typeof rec.mimeType !== 'string') continue;
      const valid = validateStagedFile({ name: rec.name, size: rec.sizeBytes, type: rec.mimeType });
      if (valid.ok) out.push({ ...valid.item, note: typeof rec.note === 'string' ? rec.note.slice(0, 200) : '' });
    }
    return out;
  } catch { return []; }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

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
  const [evidence, setEvidence] = useState<{ items: StagedEvidenceMeta[]; error: string | null }>(() => {
    try { return { items: parseStagedEvidence(sessionStorage.getItem(PENDING_EVIDENCE_STORAGE_KEY)), error: null }; }
    catch { return { items: [], error: null }; }
  });
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    try {
      const clean = draft.trim();
      if (clean) sessionStorage.setItem(PENDING_DRAFT_STORAGE_KEY, clean);
      else sessionStorage.removeItem(PENDING_DRAFT_STORAGE_KEY);
    } catch { /* ignore storage errors */ }
  }, [draft]);

  useEffect(() => {
    try {
      if (evidence.items.length > 0) sessionStorage.setItem(PENDING_EVIDENCE_STORAGE_KEY, JSON.stringify(evidence.items));
      else sessionStorage.removeItem(PENDING_EVIDENCE_STORAGE_KEY);
    } catch { /* ignore storage errors */ }
  }, [evidence.items]);

  const handleIncomingFiles = (files: FileList | File[]) => {
    const list = Array.from(files);
    setEvidence((prev) => mergeStagedEvidence(prev.items, list));
  };
  const removeStagedFile = (idx: number) => setEvidence((prev) => ({ items: prev.items.filter((_, i) => i !== idx), error: null }));
  const totalStagedBytes = evidence.items.reduce((sum, f) => sum + f.sizeBytes, 0);

  const validInvite = INVITE_CODE_FORMAT_RE.test(props.inviteCode) ? props.inviteCode : '';
  const googleStartHref = validInvite
    ? `/auth/google/start?invite=${encodeURIComponent(validInvite)}`
    : '/auth/google/start';
  const hasPasswordlessAuth = props.googleSignInEnabled || props.magicLinkEnabled;

  return (
    <div className="auth-stage" style={{ padding: '28px 16px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-start', gap: 18 }}>
      <div className="card auth-card" style={{ maxWidth: 760, width: '100%', padding: '30px 28px' }}>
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

        <div className="card-subtle" style={{ marginBottom: 20, display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'stretch' }}>
          <div style={{ flex: '1.45 1 280px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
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

          <div
            className={`attach-dropzone${isDragging ? ' drag-over' : ''}`}
            aria-label="Evidence dropzone"
            onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; setIsDragging(true); }}
            onDragLeave={(e) => { e.preventDefault(); e.stopPropagation(); if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsDragging(false); }}
            onDrop={(e) => { e.preventDefault(); e.stopPropagation(); setIsDragging(false); if (e.dataTransfer?.files?.length) handleIncomingFiles(e.dataTransfer.files); }}
            style={{ flex: '0.85 1 200px', minWidth: 0, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 8, padding: 12, background: isDragging ? 'var(--accent-soft)' : 'var(--surface)' }}
          >
            <input ref={fileInputRef} type="file" multiple accept={EVIDENCE_ACCEPT_ATTR} style={{ display: 'none' }} onChange={(e) => { if (e.target.files?.length) handleIncomingFiles(e.target.files); e.target.value = ''; }} />
            <button type="button" onClick={() => fileInputRef.current?.click()} style={{ background: 'transparent', border: 'none', padding: 0, textAlign: 'left', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 4, color: 'inherit', font: 'inherit' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }}>
                <Upload size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                Drop photos, bids, or PDFs
              </span>
              <span style={{ fontSize: 11.5, color: 'var(--ink-secondary)', lineHeight: 1.4 }}>
                Staged locally for your council after sign-in
              </span>
              <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>
                Click or drop · JPG, PNG, WebP, PDF, TXT, MD, CSV, JSON (≤50 MB)
              </span>
            </button>

            {evidence.items.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 11, color: 'var(--muted)', fontFamily: 'var(--font-mono)' }}>
                  {evidence.items.length} {evidence.items.length === 1 ? 'file' : 'files'} · {formatBytes(totalStagedBytes)}
                </div>
                <div className="attach-strip" style={{ gap: 5 }}>
                  {evidence.items.map((item, idx) => (
                    <span key={`${item.name}-${item.sizeBytes}-${item.mimeType}`} className="attach-chip" title={`${item.name} (${formatBytes(item.sizeBytes)})`} style={{ maxWidth: '100%', padding: '3px 6px', fontSize: 11 }}>
                      {item.mimeType.startsWith('image/') ? <Image size={11} style={{ flexShrink: 0 }} /> : <FileText size={11} style={{ flexShrink: 0 }} />}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 115 }}>{item.name}</span>
                      <button type="button" aria-label={`Remove ${item.name}`} onClick={() => removeStagedFile(idx)} style={{ background: 'transparent', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--muted)', display: 'inline-flex' }}>
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {evidence.error && (
              <div className="auth-alert auth-alert-error" role="alert" style={{ padding: '6px 8px', fontSize: 11.5 }}>{evidence.error}</div>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {props.googleSignInEnabled && (
            <a href={googleStartHref} className="btn btn-primary" style={{ width: '100%', justifyContent: 'center', padding: '11px 16px', fontSize: 14.5, textDecoration: 'none' }}>
              {draft.trim() || evidence.items.length > 0 ? 'Continue with Google to Ask the Council' : 'Continue with Google'}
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

      <LandingSamplePlayback />
    </div>
  );
}
