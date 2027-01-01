import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Council } from '@councilit/shared';
import { AlertTriangle, Check, Copy, ExternalLink, Link2, Trash2, X } from 'lucide-react';
import { DecisionCardPreview } from './DecisionCard';

export interface GoogleDocConflict { message?: string; docUrl?: string; docId?: string; diffSummary?: string; }
interface ShareLinkRow { id: string; mode?: 'executive' | 'dossier'; scope?: 'executive' | 'dossier'; expiresAt: string; revokedAt?: string | null; }
interface Props {
  open: boolean; mode: 'share' | 'conflict'; council: Council; authHeaders: Record<string, string>;
  conflict?: GoogleDocConflict | null; onCreateNewDocCopy: () => Promise<void>; onClose: () => void;
}

export function safeHttpsUrl(raw?: string | null): string | null {
  if (!raw) return null;
  try { const u = new URL(raw); return u.protocol === 'https:' ? u.toString() : null; } catch { return null; }
}
const fmtTs = (iso?: string | null) => (!iso ? '—' : Number.isNaN(Date.parse(iso)) ? iso : new Date(iso).toLocaleString());
const LBL: React.CSSProperties = { fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.04em' };
const COL: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 10 };

export function ShareExportModal({ open, mode, council, authHeaders, conflict, onCreateNewDocCopy, onClose }: Props) {
  const [links, setLinks] = useState<ShareLinkRow[]>([]), [loading, setLoading] = useState(false);
  const [ttlHours, setTtlHours] = useState(168), [readoutMode, setReadoutMode] = useState<'executive' | 'dossier'>('executive');
  const [createdLink, setCreatedLink] = useState<{ id?: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false), [busyKey, setBusyKey] = useState<string | null>(null), [error, setError] = useState<string | null>(null);
  const isConfidential = council.dataClass === 'confidential', authToken = authHeaders.Authorization ?? '';
  const headersRef = useRef(authHeaders); headersRef.current = authHeaders;
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;
  const councilIdRef = useRef(council.id); councilIdRef.current = council.id;

  const loadLinks = useCallback(async (signal?: AbortSignal) => {
    const reqId = council.id; setLoading(true);
    try {
      const res = await fetch(`/api/councils/${encodeURIComponent(reqId)}/share-links`, { headers: headersRef.current, credentials: 'include', signal });
      if (councilIdRef.current !== reqId) return;
      if (!res.ok) { const b = (await res.json().catch(() => ({}))) as { error?: string; message?: string }; setError(b.message ?? b.error ?? `Failed to load share links (HTTP ${res.status}).`); return; }
      const raw = (await res.json()) as ShareLinkRow[] | { links?: ShareLinkRow[]; shareLinks?: ShareLinkRow[] };
      setLinks((Array.isArray(raw) ? raw : raw.links ?? raw.shareLinks ?? []).filter((l) => !l.revokedAt));
    } catch (e) { if ((e as { name?: string })?.name !== 'AbortError' && councilIdRef.current === reqId) setError('Unable to reach share-links API.'); }
    finally { if (!signal?.aborted && councilIdRef.current === reqId) setLoading(false); }
  }, [council.id, authToken]);

  useEffect(() => {
    if (!open) return;
    setError(null); setCreatedLink(null); setCopied(false); setLinks([]);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCloseRef.current(); };
    window.addEventListener('keydown', onKey);
    const ac = new AbortController();
    if (mode === 'share' && !isConfidential) void loadLinks(ac.signal);
    return () => { ac.abort(); window.removeEventListener('keydown', onKey); };
  }, [open, mode, isConfidential, loadLinks]);

  if (!open) return null;

  const mutateLink = async (key: string, path: string, method: 'POST' | 'DELETE', payload?: unknown) => {
    const reqId = council.id; setBusyKey(key); setError(null); if (method === 'POST') setCopied(false);
    try {
      const res = await fetch(`/api/councils/${encodeURIComponent(reqId)}/share-links${path}`, {
        method, headers: headersRef.current, credentials: 'include', ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
      const b = (await res.json().catch(() => ({}))) as { id?: string; url?: string; shareUrl?: string; token?: string; link?: { id?: string; url?: string }; error?: string; message?: string };
      if (councilIdRef.current !== reqId) return;
      if (!res.ok) { setError(b.message ?? b.error ?? `Request failed (HTTP ${res.status}).`); return; }
      if (method === 'POST') {
        const url = b.url ?? b.shareUrl ?? b.link?.url ?? (b.token ? `${window.location.origin}/s/${encodeURIComponent(b.token)}` : null);
        setCreatedLink(url ? { id: b.id ?? b.link?.id, url } : null);
      } else if (method === 'DELETE') {
        setCreatedLink((prev) => (prev && (!prev.id || key === `rev:${prev.id}`) ? null : prev));
      }
      await loadLinks();
    } catch { if (councilIdRef.current === reqId) setError('Network error updating share links.'); } finally { setBusyKey(null); }
  };

  const existingDocUrl = safeHttpsUrl(conflict?.docUrl ?? council.googleDoc?.url);

  return (
    <div className="modal-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label={mode === 'share' ? 'Share Read-Only Brief' : 'Google Doc Conflict'}>
      <div className="card" style={{ width: '100%', maxWidth: 540, maxHeight: '86vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <div style={{ fontFamily: 'var(--font-serif)', fontSize: 20, fontWeight: 600 }}>{mode === 'share' ? 'Expiring Read-Only Share Links' : 'Google Doc Has Manual Edits'}</div>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose} title="Close"><X size={16} /></button>
        </div>
        {mode === 'share' ? (isConfidential ? (
          <div className="card-subtle" style={{ borderLeft: '3px solid var(--warn)', fontSize: 13.5 }}>
            <strong>Disabled for Confidential Councils:</strong> Public expiring share links cannot be created when data classification is <code>confidential</code>.
          </div>
        ) : (
          <>
            <div className="card-subtle" style={COL}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <label className="field-label" style={{ marginBottom: 0 }}>Expires In<select className="select" value={ttlHours} onChange={(e) => setTtlHours(Number(e.target.value))}><option value={24}>24 hours</option><option value={168}>7 days</option><option value={720}>30 days</option></select></label>
                <label className="field-label" style={{ marginBottom: 0 }}>Readout Scope<select className="select" value={readoutMode} onChange={(e) => setReadoutMode(e.target.value as 'executive' | 'dossier')}><option value="executive">Executive Brief</option><option value="dossier">Full Dossier</option></select></label>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-primary btn-sm" disabled={busyKey === 'create'} onClick={() => void mutateLink('create', '', 'POST', { ttlHours, mode: readoutMode })}><Link2 size={13} /> {busyKey === 'create' ? 'Creating...' : 'Create Expiring Link'}</button>
              </div>
            </div>
            {createdLink && (
              <div className="card-subtle" style={{ ...COL, gap: 6, borderColor: 'var(--accent)' }}>
                <div style={{ ...LBL, color: 'var(--accent)' }}>New Share Link (shown once)</div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <code style={{ fontFamily: 'var(--font-mono)', fontSize: 12, wordBreak: 'break-all' }}>{createdLink.url}</code>
                  <button type="button" className="btn btn-sm" onClick={async () => { try { await navigator.clipboard.writeText(createdLink.url); setCopied(true); } catch { setError('Clipboard unavailable.'); } }}>{copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy'}</button>
                </div>
              </div>
            )}
            {error && <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>{error}</div>}
            <div style={{ ...COL, gap: 8 }}>
              <div style={LBL}>Active Links ({links.length})</div>
              {loading ? <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>Loading active links...</div>
                : links.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>No active share links for this council.</div>
                : links.map((l) => (
                  <div key={l.id} className="card-subtle" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className="pill">{(l.mode ?? l.scope) === 'dossier' ? 'Full Dossier' : 'Executive Brief'}</span>
                      <span style={{ fontSize: 12, color: 'var(--muted)' }}>Expires {fmtTs(l.expiresAt)}</span>
                    </div>
                    <button type="button" className="btn btn-sm" disabled={busyKey === `rev:${l.id}`} onClick={() => void mutateLink(`rev:${l.id}`, `/${encodeURIComponent(l.id)}`, 'DELETE')}><Trash2 size={12} /> {busyKey === `rev:${l.id}` ? 'Revoking...' : 'Revoke'}</button>
                  </div>
                ))}
            </div>
            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
              <DecisionCardPreview council={council} />
            </div>
          </>
        )) : (
          <>
            <div className="card-subtle" style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn)', display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13 }}>
              <AlertTriangle size={18} style={{ color: 'var(--warn)', flexShrink: 0, marginTop: 2 }} />
              <div><strong>Manual edits detected — nothing was overwritten.</strong> {conflict?.message ?? 'The linked Google Doc changed since the last sync. Single-writer safety preserved your human edits.'}</div>
            </div>
            {conflict?.diffSummary && <pre style={{ margin: 0, padding: 12, borderRadius: 8, background: 'var(--surface-subtle)', border: '1px solid var(--border)', fontFamily: 'var(--font-mono)', fontSize: 12, whiteSpace: 'pre-wrap', maxHeight: 200, overflowY: 'auto' }}>{conflict.diffSummary}</pre>}
            {error && <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>{error}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
              {existingDocUrl && <a href={existingDocUrl} target="_blank" rel="noopener noreferrer" className="btn btn-sm"><ExternalLink size={13} /> Open Existing Google Doc</a>}
              <button type="button" className="btn btn-primary btn-sm" disabled={busyKey === 'copy'} onClick={async () => {
                setBusyKey('copy'); setError(null);
                try { await onCreateNewDocCopy(); } catch (e) { setError(e instanceof Error ? e.message : 'Failed to export copy.'); } finally { setBusyKey(null); }
              }}>{busyKey === 'copy' ? 'Exporting...' : 'Export as New Google Doc Copy'}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
