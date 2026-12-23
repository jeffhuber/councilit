import React, { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Compass, Download, FileText, ShieldAlert } from 'lucide-react';

interface SharedBriefPayload {
  title?: string; status?: string; mode?: 'executive' | 'dossier'; scope?: 'executive' | 'dossier';
  draftVersion?: number | null; version?: number | null; draftHash?: string | null;
  expiresAt?: string | null; readoutMarkdown?: string; markdown?: string; content?: string; whatCouldChange?: string | null;
}

const fmtDate = (iso?: string | null) => (!iso ? null : Number.isNaN(Date.parse(iso)) ? iso : new Date(iso).toLocaleString());
const fmtStatus = (s?: string) => (s ? s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : '');

export function SharedBriefView({ token }: { token: string }) {
  const [data, setData] = useState<SharedBriefPayload | null>(null), [loading, setLoading] = useState(Boolean(token));
  const [errKind, setErrKind] = useState<'expired' | 'network' | null>(token ? null : 'expired');

  useEffect(() => { document.documentElement.dataset.theme = localStorage.getItem('councilit_theme') === 'dark' ? 'dark' : 'light'; }, []);
  useEffect(() => {
    if (!token) { setLoading(false); setErrKind('expired'); return; }
    const ac = new AbortController();
    setLoading(true); setErrKind(null);
    fetch(`/api/share/${encodeURIComponent(token)}`, { credentials: 'omit', signal: ac.signal })
      .then(async (res) => {
        if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) {
          setErrKind(res.status >= 500 || res.status === 429 ? 'network' : 'expired'); setData(null); return;
        }
        const raw = (await res.json()) as SharedBriefPayload & { brief?: SharedBriefPayload; share?: SharedBriefPayload };
        setData(raw.brief ?? raw.share ?? raw);
      })
      .catch((e: { name?: string }) => { if (e?.name !== 'AbortError') setErrKind('network'); })
      .finally(() => { if (!ac.signal.aborted) setLoading(false); });
    return () => ac.abort();
  }, [token]);

  const encoded = encodeURIComponent(token), isDossier = (data?.mode ?? data?.scope) === 'dossier';
  const draftVersion = data?.draftVersion ?? data?.version ?? null, expiresLabel = fmtDate(data?.expiresAt);

  return (
    <div style={{ minHeight: '100dvh', background: 'var(--bg)', color: 'var(--ink)' }}>
      <header className="studio-topbar no-print">
        <div className="brand-mark" style={{ fontSize: 16 }}><span className="brand-dot" /> Council It · {isDossier ? 'Shared Full Dossier' : 'Shared Executive Brief'}</div>
        {data && (
          <div className="topbar-actions" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <a href={`/api/share/${encoded}/export.pdf`} className="btn btn-sm" download><Download size={13} /> Download .pdf</a>
            <a href={`/api/share/${encoded}/export.md`} className="btn btn-sm" download><FileText size={13} /> Download .md</a>
          </div>
        )}
      </header>
      <main style={{ padding: '28px 18px 64px' }}>
        <div className="editorial-measure" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {loading && <div className="card" style={{ color: 'var(--muted)', textAlign: 'center', padding: '36px 20px' }}>Loading shared decision brief...</div>}
          {!loading && errKind && (
            <div className="card" style={{ textAlign: 'center', padding: '36px 24px', maxWidth: 520, margin: '28px auto 0' }}>
              <ShieldAlert size={26} style={{ color: 'var(--accent)', marginBottom: 10 }} />
              <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 22, fontWeight: 600, margin: '0 0 8px' }}>{errKind === 'expired' ? 'This shared brief link has expired or been revoked.' : 'Unable to load shared brief.'}</h1>
              <p style={{ margin: '0 0 18px', fontSize: 13.5, color: 'var(--muted)' }}>{errKind === 'expired' ? 'Ask the council owner for a fresh expiring link if you still need access.' : 'Check your connection and refresh.'}</p>
              <a href="/" className="btn btn-sm">Open Council It Studio</a>
            </div>
          )}
          {!loading && data && (
            <>
              <div>
                <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 28, fontWeight: 600, margin: '0 0 10px', lineHeight: 1.2 }}>{data.title ?? 'Shared Decision Brief'}</h1>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  {data.status && <span className={`pill ${data.status === 'accepted' || data.status === 'ready_to_accept' ? 'pill-ok' : 'pill-accent'}`}>{fmtStatus(data.status)}</span>}
                  {draftVersion != null && <span className="pill pill-accent">Draft v{draftVersion}</span>}
                  {data.draftHash && <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5, color: 'var(--muted)' }}>{data.draftHash}</code>}
                  {expiresLabel && <span className="pill">Expires {expiresLabel}</span>}
                </div>
              </div>
              <article className="card" style={{ padding: '24px 26px' }}><div className="prose"><ReactMarkdown remarkPlugins={[remarkGfm]}>{data.readoutMarkdown ?? data.markdown ?? data.content ?? ''}</ReactMarkdown></div></article>
              {data.whatCouldChange && (
                <div className="card-subtle" style={{ borderLeft: '3px solid var(--accent)', padding: '14px 18px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--accent)', marginBottom: 6 }}><Compass size={13} /> What Could Change the Decision</div>
                  <div style={{ fontSize: 14, color: 'var(--ink)' }}>{data.whatCouldChange}</div>
                </div>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
