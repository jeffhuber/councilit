import React from 'react';
import type { Council } from '@councilit/shared';
import { Archive, ArchiveRestore, Check, Copy, Download, ExternalLink, FileText, Link2, PanelLeftOpen, PanelRight, Pause, Play, Printer } from 'lucide-react';

export type StudioActiveView = 'composer' | 'council' | 'analytics' | 'settings';

export const STATUS_BADGE: Record<Council['status'], { label: string; cls: string }> = {
  briefed: { label: 'Briefed', cls: '' },
  round1_blind: { label: 'Blind Round 1', cls: 'pill-accent' },
  synthesizing: { label: 'Synthesizing', cls: 'pill-accent' },
  critiquing: { label: 'Peer Critique', cls: 'pill-accent' },
  revising: { label: 'Revising', cls: 'pill-accent' },
  ready_to_accept: { label: 'Ready to Accept', cls: 'pill-ok' },
  needs_evidence: { label: 'Needs Evidence', cls: 'pill-warn' },
  needs_preference: { label: 'Needs Preference', cls: 'pill-warn' },
  degraded: { label: 'Degraded', cls: 'pill-warn' },
  accepted: { label: 'Accepted', cls: 'pill-ok' },
  killed: { label: 'Closed', cls: '' },
};

function safeHttpsUrl(raw?: string | null): string | null {
  if (!raw) return null;
  try { const u = new URL(raw); return u.protocol === 'https:' ? u.toString() : null; } catch { return null; }
}

export interface StudioTopbarProps {
  activeView: StudioActiveView;
  activeCouncil: Council | null;
  displayedDraft: Council['drafts'][number] | null;
  latestDraft: Council['drafts'][number] | null;
  viewingLatestDraft: boolean;
  canFinalizeActiveCouncil: boolean;
  canAcceptActiveDraft: boolean;
  sidebarCollapsed: boolean;
  onOpenSidebar: () => void;
  powerUserMode: boolean;
  exportOpen: boolean;
  onToggleExport: () => void;
  onCloseExport: () => void;
  ownerKey: string;
  onNotice: (message: string) => void;
  gdocBusy: boolean;
  archiving: boolean;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onDownloadExport: (format: 'md' | 'pdf', mode: 'executive' | 'dossier') => Promise<void> | void;
  onCopyBrief: () => Promise<void> | void;
  onOpenShare: () => void;
  onExportGoogleDoc: () => Promise<void> | void;
  onPrintBrief: () => void;
  onToggleArchive: (councilId: string, archived: boolean) => Promise<void> | void;
  onTogglePause: () => Promise<void> | void;
  onAccept: () => Promise<void> | void;
}

export function StudioTopbar({
  activeView,
  activeCouncil,
  displayedDraft,
  latestDraft,
  viewingLatestDraft,
  canFinalizeActiveCouncil,
  canAcceptActiveDraft,
  sidebarCollapsed,
  onOpenSidebar,
  powerUserMode,
  exportOpen,
  onToggleExport,
  onCloseExport,
  ownerKey,
  onNotice,
  gdocBusy,
  archiving,
  inspectorOpen,
  onToggleInspector,
  onDownloadExport,
  onCopyBrief,
  onOpenShare,
  onExportGoogleDoc,
  onPrintBrief,
  onToggleArchive,
  onTogglePause,
  onAccept,
}: StudioTopbarProps) {
  const statusMeta = activeCouncil ? STATUS_BADGE[activeCouncil.status] : null;
  const googleDocUrl = safeHttpsUrl(activeCouncil?.googleDoc?.url);

  return (
    <header className="studio-topbar no-print">
      <div className="topbar-title-group" style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        {sidebarCollapsed && (
          <button type="button" className="btn btn-ghost btn-icon" title="Open sidebar" onClick={onOpenSidebar}>
            <PanelLeftOpen size={16} />
          </button>
        )}
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span style={{ fontFamily: 'var(--font-serif)', fontSize: 18, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {activeView === 'composer'
                ? 'New Council'
                : activeView === 'analytics'
                  ? 'Model Leaderboard'
                  : activeView === 'settings'
                    ? (powerUserMode ? 'Settings & Diagnostics' : 'Settings')
                    : activeCouncil?.title ?? 'Council It'}
            </span>
            {activeView === 'council' && statusMeta && (
              <span className={`pill ${statusMeta.cls}`}>{statusMeta.label}</span>
            )}
            {activeView === 'council' && activeCouncil?.archived && (
              <span className="pill">Archived</span>
            )}
          </div>
        </div>
      </div>

      {activeView === 'council' && activeCouncil && (
        <div className="topbar-actions" style={{ display: 'flex', alignItems: 'center', gap: 8, position: 'relative' }}>
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              className="btn btn-sm"
              aria-haspopup="menu"
              aria-expanded={exportOpen}
              onClick={onToggleExport}
            >
              <Download size={13} />
              Export
            </button>
            {exportOpen && (
              <div className="menu-popover" role="menu">
                {displayedDraft?.artifactHtml && (
                  <button
                    type="button"
                    role="menuitem"
                    className="nav-item"
                    onClick={async () => {
                      onCloseExport();
                      try {
                        const res = await fetch(`/api/councils/${encodeURIComponent(activeCouncil.id)}/export.html?draftVersion=${displayedDraft.version}`, {
                          headers: ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {},
                          credentials: 'include',
                        });
                        if (!res.ok) { onNotice(`HTML export failed (${res.status}).`); return; }
                        const blob = await res.blob();
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = `${activeCouncil.id.toLowerCase()}-draft-v${displayedDraft.version}.html`;
                        document.body.appendChild(a);
                        a.click();
                        a.remove();
                        URL.revokeObjectURL(url);
                      } catch {
                        onNotice('HTML export failed due to a network error.');
                      }
                    }}
                  >
                    <span className="nav-item-main"><FileText size={14} /> Interactive Prototype (.html)</span>
                  </button>
                )}
                <button type="button" role="menuitem" className="nav-item" onClick={() => void onDownloadExport('pdf', 'executive')}>
                  <span className="nav-item-main"><FileText size={14} /> Executive Brief (.pdf)</span>
                </button>
                <button type="button" role="menuitem" className="nav-item" onClick={() => void onDownloadExport('md', 'executive')}>
                  <span className="nav-item-main"><FileText size={14} /> Executive Brief (.md)</span>
                </button>
                <button type="button" role="menuitem" className="nav-item" onClick={() => void onDownloadExport('pdf', 'dossier')}>
                  <span className="nav-item-main"><Download size={14} /> Full Dossier (.pdf)</span>
                </button>
                <button type="button" role="menuitem" className="nav-item" onClick={() => void onDownloadExport('md', 'dossier')}>
                  <span className="nav-item-main"><Download size={14} /> Full Dossier (.md)</span>
                </button>
                <button type="button" role="menuitem" className="nav-item" onClick={() => void onCopyBrief()}>
                  <span className="nav-item-main"><Copy size={14} /> Copy Brief Markdown</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="nav-item"
                  disabled={activeCouncil.dataClass === 'confidential'}
                  title={activeCouncil.dataClass === 'confidential' ? 'Share links are disabled for Confidential councils' : undefined}
                  onClick={() => { onCloseExport(); onOpenShare(); }}
                >
                  <span className="nav-item-main"><Link2 size={14} /> Share Read-Only Link...</span>
                </button>
                <button type="button" role="menuitem" className="nav-item" disabled={gdocBusy} onClick={() => void onExportGoogleDoc()}>
                  <span className="nav-item-main"><FileText size={14} /> {gdocBusy ? 'Exporting Google Doc...' : activeCouncil.googleDoc ? 'Update Google Doc' : 'Export to Google Docs'}</span>
                </button>
                {googleDocUrl && (
                  <a href={googleDocUrl} target="_blank" rel="noopener noreferrer" role="menuitem" className="nav-item" style={{ textDecoration: 'none' }} onClick={onCloseExport}><span className="nav-item-main"><ExternalLink size={14} /> Open Linked Google Doc</span></a>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="nav-item"
                  onClick={() => { onCloseExport(); onPrintBrief(); }}
                >
                  <span className="nav-item-main"><Printer size={14} /> Print Brief</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            className="btn btn-sm"
            disabled={archiving}
            onClick={() => void onToggleArchive(activeCouncil.id, !activeCouncil.archived)}
          >
            {activeCouncil.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
            {activeCouncil.archived ? 'Unarchive' : 'Archive'}
          </button>

          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void onTogglePause()}
          >
            {activeCouncil.paused ? <Play size={13} /> : <Pause size={13} />}
            {activeCouncil.paused ? 'Resume' : 'Pause'}
          </button>

          <button
            type="button"
            className={`btn btn-sm ${activeCouncil.status === 'accepted' ? 'btn-accepted' : canAcceptActiveDraft ? 'btn-primary' : ''}`}
            disabled={!canAcceptActiveDraft}
            title={
              !canFinalizeActiveCouncil && activeCouncil.status !== 'accepted'
                ? 'Only workspace admins or members with finalize permission can accept drafts'
                : displayedDraft && !viewingLatestDraft
                  ? `Switch to latest draft v${latestDraft?.version} to accept`
                  : undefined
            }
            onClick={() => void onAccept()}
          >
            <Check size={13} />
            {activeCouncil.status === 'accepted'
              ? 'Accepted'
              : displayedDraft
                ? viewingLatestDraft
                  ? `Accept v${displayedDraft.version}`
                  : `Viewing v${displayedDraft.version}`
                : 'Pending'}
          </button>

          <button
            type="button"
            className={`btn btn-icon ${inspectorOpen ? 'btn-primary' : 'btn-ghost'}`}
            title="Toggle Inspector"
            onClick={onToggleInspector}
          >
            <PanelRight size={16} />
          </button>
        </div>
      )}
    </header>
  );
}
