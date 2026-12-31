import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Link2, Plus, RefreshCw, Trash2 } from 'lucide-react';

export interface AdminBetaInvite {
  id: string;
  label: string;
  maxUses: number;
  usedCount: number;
  maxCouncils: number;
  creditCapUsd: number;
  perCouncilCapUsd: number;
  createdBy: string;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

interface Props {
  authHeaders: Record<string, string>;
}

const fmtDate = (iso: string | null) =>
  !iso ? 'No expiry' : Number.isNaN(Date.parse(iso)) ? iso : new Date(iso).toLocaleDateString();

export function AdminInvitesCard({ authHeaders }: Props) {
  const [signupMode, setSignupMode] = useState<string>('invite_only');
  const [invites, setInvites] = useState<AdminBetaInvite[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [maxUses, setMaxUses] = useState('1');
  const [maxCouncils, setMaxCouncils] = useState('20');
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [latestJoinUrl, setLatestJoinUrl] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const headersRef = useRef(authHeaders);
  headersRef.current = authHeaders;
  const authToken = authHeaders.Authorization ?? '';

  const loadInvites = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setErr(null);
    try {
      const res = await fetch('/api/admin/invites', { headers: headersRef.current, credentials: 'include', signal });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setErr(body.error ?? `Failed to load invites (HTTP ${res.status}).`);
        return;
      }
      const data = (await res.json()) as { signupMode?: string; invites?: AdminBetaInvite[] };
      setSignupMode(data.signupMode ?? 'invite_only');
      setInvites(Array.isArray(data.invites) ? data.invites : []);
    } catch (e) {
      if ((e as { name?: string })?.name !== 'AbortError') setErr('Unable to reach invites API.');
    } finally {
      setLoading(false);
    }
  }, [authToken]);

  useEffect(() => {
    const ac = new AbortController();
    void loadInvites(ac.signal);
    return () => ac.abort();
  }, [loadInvites]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const usesNum = Number(maxUses);
    const councilsNum = Number(maxCouncils);
    if (!Number.isInteger(usesNum) || usesNum < 1 || usesNum > 500) { setErr('Max uses must be an integer between 1 and 500.'); return; }
    if (!Number.isInteger(councilsNum) || councilsNum < 1 || councilsNum > 1000) { setErr('Free councils must be an integer between 1 and 1000.'); return; }
    setCreating(true);
    setErr(null);
    setCopiedUrl(false);
    try {
      const res = await fetch('/api/admin/invites', {
        method: 'POST',
        headers: headersRef.current,
        credentials: 'include',
        body: JSON.stringify({ label: label.trim(), maxUses: usesNum, maxCouncils: councilsNum }),
      });
      const data = (await res.json().catch(() => ({}))) as { joinUrl?: string; error?: string };
      if (!res.ok) { setErr(data.error ?? `Failed to create invite (HTTP ${res.status}).`); return; }
      setLatestJoinUrl(data.joinUrl ?? null);
      setLabel('');
      await loadInvites();
    } catch {
      setErr('Network error creating invite link.');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (id: string) => {
    setRevokingId(id);
    setErr(null);
    try {
      const res = await fetch(`/api/admin/invites/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: headersRef.current,
        credentials: 'include',
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setErr(data.error ?? `Failed to revoke invite (HTTP ${res.status}).`);
        return;
      }
      await loadInvites();
    } catch {
      setErr('Network error revoking invite.');
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Link2 size={16} style={{ color: 'var(--muted)' }} />
          <h2 style={{ fontFamily: 'var(--font-serif)', fontSize: 18, fontWeight: 600, margin: 0 }}>Beta Invite Links</h2>
          <span className="pill">{signupMode}</span>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" disabled={loading} onClick={() => void loadInvites()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
        Create single-use or multi-use invite links. Each invited user automatically receives an isolated private workspace with starter free councils — no setup or API keys required.
      </div>

      <form onSubmit={handleCreate} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8, alignItems: 'end' }}>
        <label className="field-label" style={{ marginBottom: 0 }}>
          Label (optional)
          <input className="input" placeholder="e.g. Friends Beta" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={120} />
        </label>
        <label className="field-label" style={{ marginBottom: 0 }}>
          Uses
          <input className="input" type="number" min={1} max={500} value={maxUses} onChange={(e) => setMaxUses(e.target.value)} />
        </label>
        <label className="field-label" style={{ marginBottom: 0 }}>
          Free Councils
          <input className="input" type="number" min={1} max={1000} value={maxCouncils} onChange={(e) => setMaxCouncils(e.target.value)} />
        </label>
        <button type="submit" className="btn btn-primary btn-sm" disabled={creating} style={{ height: 36 }}>
          <Plus size={13} /> {creating ? 'Creating...' : 'Create Link'}
        </button>
      </form>

      {latestJoinUrl && (
        <div className="card-subtle" style={{ borderColor: 'var(--accent)', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>Invite link ready (shown once — copy now):</div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <code style={{ fontFamily: 'var(--font-mono)', fontSize: 12, wordBreak: 'break-all' }}>{latestJoinUrl}</code>
            <button
              type="button"
              className="btn btn-sm"
              onClick={async () => {
                try { await navigator.clipboard.writeText(latestJoinUrl); setCopiedUrl(true); } catch { setErr('Clipboard unavailable; copy manually.'); }
              }}
            >
              {copiedUrl ? <Check size={13} /> : <Copy size={13} />} {copiedUrl ? 'Copied' : 'Copy Link'}
            </button>
          </div>
        </div>
      )}

      {err && <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>{err}</div>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {invites.length === 0 ? (
          !err && <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>{loading ? 'Loading invites...' : 'No invite links created yet.'}</div>
        ) : (
          invites.map((inv) => {
            const expired = Boolean(inv.expiresAt && Date.parse(inv.expiresAt) <= Date.now());
            const exhausted = inv.usedCount >= inv.maxUses;
            const active = !inv.revokedAt && !expired && !exhausted;
            const statusLabel = inv.revokedAt ? 'Revoked' : expired ? 'Expired' : exhausted ? 'Used Up' : 'Active';
            return (
              <div key={inv.id} className="card-subtle" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13 }}>{inv.label || inv.id}</strong>
                    <span className={`pill ${active ? 'pill-ok' : ''}`}>{statusLabel}</span>
                    <span className="pill">{inv.usedCount}/{inv.maxUses} used</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                    {inv.maxCouncils} free councils · ${inv.creditCapUsd.toFixed(2)} cap (${inv.perCouncilCapUsd.toFixed(2)}/council) · Expires {fmtDate(inv.expiresAt)}
                  </div>
                </div>
                {!inv.revokedAt && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={revokingId === inv.id}
                    onClick={() => void handleRevoke(inv.id)}
                  >
                    <Trash2 size={12} /> {revokingId === inv.id ? 'Revoking...' : 'Revoke'}
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
