import React, { useEffect, useState } from 'react';
import type { WorkspaceId } from '@councilit/shared';
import { Trash2, UserPlus, X } from 'lucide-react';
import { formatWorkspaceLabel } from './Sidebar';

interface AdminUserRow { email: string; displayName: string; allowedWorkspaces: WorkspaceId[]; finalizeWorkspaces?: WorkspaceId[]; isAdmin: boolean; source: 'db' | 'env'; }

export function AdminAccessModal({ open, onClose, authHeaders, currentUserEmail }: {
  open: boolean; onClose: () => void; authHeaders: Record<string, string>; currentUserEmail: string;
}) {
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [availableWorkspaces, setAvailableWorkspaces] = useState<WorkspaceId[]>(['personal']);
  const [newWorkspaceSlug, setNewWorkspaceSlug] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [workspaces, setWorkspaces] = useState<WorkspaceId[]>(['personal']);
  const [finalizeWorkspaces, setFinalizeWorkspaces] = useState<WorkspaceId[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const loadUsers = async () => {
    try {
      const res = await fetch('/api/admin/users', { headers: authHeaders, credentials: 'include' });
      if (res.ok) {
        const data = (await res.json()) as { users: AdminUserRow[]; workspaces?: WorkspaceId[] };
        setUsers(data.users);
        if (Array.isArray(data.workspaces) && data.workspaces.length > 0) setAvailableWorkspaces(data.workspaces);
      }
      else setStatus('Failed to load access list.');
    } catch { setStatus('Network error loading access list.'); }
  };

  useEffect(() => {
    if (!open) return;
    setStatus(null);
    void loadUsers();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;
  const toggleWs = (ws: WorkspaceId) => {
    const removing = workspaces.includes(ws);
    setWorkspaces((p) => (p.includes(ws) ? p.filter((w) => w !== ws) : [...p, ws]));
    if (removing) setFinalizeWorkspaces((f) => f.filter((w) => w !== ws));
  };
  const toggleFinalizeWs = (ws: WorkspaceId) => setFinalizeWorkspaces((p) => (p.includes(ws) ? p.filter((w) => w !== ws) : [...p, ws]));
  const runAction = async (fn: () => Promise<Response>, onOk: (d: { revokedSessions?: number; workspace?: { id: WorkspaceId } }) => string) => {
    setBusy(true); setStatus(null);
    try {
      const res = await fn();
      const data = (await res.json().catch(() => ({}))) as { error?: string; revokedSessions?: number; workspace?: { id: WorkspaceId } };
      if (!res.ok) { setStatus(data.error ?? 'Request failed.'); return; }
      setStatus(onOk(data));
      await loadUsers();
    } catch { setStatus('Network error saving access changes.'); } finally { setBusy(false); }
  };

  return (
    <div className="modal-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="Manage Workspace Access">
      <div className="card" style={{ width: '100%', maxWidth: 560, maxHeight: '86vh', overflowY: 'auto' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <div style={{ fontFamily: 'var(--font-serif)', fontSize: 20, fontWeight: 600 }}>People &amp; Workspace Access</div>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose} title="Close"><X size={16} /></button>
        </div>
        <form className="card-subtle" style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 10 }} onSubmit={(e) => {
          e.preventDefault();
          const slug = newWorkspaceSlug.trim().toLowerCase();
          if (!slug) return;
          void runAction(
            () => fetch('/api/admin/workspaces', { method: 'POST', headers: authHeaders, credentials: 'include', body: JSON.stringify({ id: slug }) }),
            (d) => {
              const createdId = d.workspace?.id ?? slug;
              setNewWorkspaceSlug('');
              setAvailableWorkspaces((p) => (p.includes(createdId) ? p : [...p, createdId]));
              setWorkspaces((p) => (p.includes(createdId) ? p : [...p, createdId]));
              return `Workspace "${createdId}" created.`;
            },
          );
        }}>
          <input className="input" style={{ flex: 1, fontSize: 12 }} placeholder="New workspace slug (e.g. team, product_eng)" value={newWorkspaceSlug} onChange={(e) => setNewWorkspaceSlug(e.target.value)} />
          <button type="submit" className="btn btn-sm" disabled={busy || !newWorkspaceSlug.trim()}>Add Workspace</button>
        </form>
        <form className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 14 }} onSubmit={(e) => {
          e.preventDefault();
          if (!email.trim() || workspaces.length === 0) return;
          void runAction(
            () => fetch('/api/admin/users', { method: 'POST', headers: authHeaders, credentials: 'include', body: JSON.stringify({ email: email.trim(), displayName: displayName.trim(), allowedWorkspaces: workspaces, finalizeWorkspaces: finalizeWorkspaces.filter((w) => workspaces.includes(w)), isAdmin: false }) }),
            (d) => { setEmail(''); setDisplayName(''); setWorkspaces([availableWorkspaces[0] ?? 'personal']); setFinalizeWorkspaces([]); return `Access saved${d.revokedSessions ? ` (${d.revokedSessions} session revoked)` : ''}.`; },
          );
        }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <input className="input" type="email" required placeholder="user@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
            <input className="input" placeholder="Display name (optional)" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 12.5 }}>
            {availableWorkspaces.map((ws) => (
              <label key={ws} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input type="checkbox" checked={workspaces.includes(ws)} onChange={() => toggleWs(ws)} /> {formatWorkspaceLabel(ws)}
              </label>
            ))}
          </div>
          {workspaces.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }}>
              <span>Can finalize / accept drafts:</span>
              {workspaces.map((ws) => (
                <label key={`fin-${ws}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                  <input type="checkbox" checked={finalizeWorkspaces.includes(ws)} onChange={() => toggleFinalizeWs(ws)} /> {formatWorkspaceLabel(ws)}
                </label>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !email.trim() || workspaces.length === 0}><UserPlus size={13} /> Save Access</button>
          </div>
        </form>
        {status && <div className="card-subtle" style={{ fontSize: 12.5, marginBottom: 12 }}>{status}</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {users.map((u) => {
            const isSelf = u.email.toLowerCase() === currentUserEmail.toLowerCase();
            return (
              <div key={u.email} className="card-subtle" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13 }}>{u.displayName || u.email}</strong>
                    {u.displayName && <span style={{ fontSize: 12, color: 'var(--muted)' }}>{u.email}</span>}
                    <span className="pill" style={{ fontSize: 10.5 }}>{u.source}</span>
                    {u.isAdmin && <span className="pill pill-accent" style={{ fontSize: 10.5 }}>Admin</span>}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
                    {u.allowedWorkspaces.length === 0 ? <span className="pill pill-danger" style={{ fontSize: 10.5 }}>Revoked</span> : u.allowedWorkspaces.map((ws) => (
                      <span key={ws} className={`pill ${!u.isAdmin && u.finalizeWorkspaces?.includes(ws) ? 'pill-ok' : ''}`} style={{ fontSize: 10.5 }}>
                        {ws}{!u.isAdmin && u.finalizeWorkspaces?.includes(ws) ? ' · finalize' : ''}
                      </span>
                    ))}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                  <button type="button" className="btn btn-sm" disabled={u.isAdmin} onClick={() => { setEmail(u.email); setDisplayName(u.displayName); setWorkspaces(u.allowedWorkspaces.length ? u.allowedWorkspaces : [availableWorkspaces[0] ?? 'personal']); setFinalizeWorkspaces(u.finalizeWorkspaces ?? []); }}>Edit</button>
                  <button type="button" className="btn btn-ghost btn-icon" disabled={busy || isSelf} title={isSelf ? 'Cannot revoke own access' : `Revoke ${u.email}`} onClick={() => void runAction(() => fetch(`/api/admin/users/${encodeURIComponent(u.email)}`, { method: 'DELETE', headers: authHeaders, credentials: 'include' }), (d) => `Revoked ${u.email}${d.revokedSessions ? ` (${d.revokedSessions} session killed)` : ''}.`)}><Trash2 size={13} /></button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
