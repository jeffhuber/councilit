import React, { Suspense, type FormEvent } from 'react';
import type { Council, Project } from '@councilit/shared';
import { redactSensitiveData } from '@councilit/shared/pii';
import { Copy, Download, ExternalLink, FileText, Link2, Printer, Send } from 'lucide-react';
import type { ShareModalState, SteerPiiState } from '../hooks/useCouncilActions';
import type { SessionUser } from '../hooks/useStudioSession';
import { BottomSheet } from './BottomSheet';
import { MobileBottomBar } from './MobileBottomBar';
import type { StudioActiveView } from './StudioTopbar';

const AdminAccessModal = React.lazy(() => import('./AdminAccessModal').then((m) => ({ default: m.AdminAccessModal })));
const CommandPalette = React.lazy(() => import('./CommandPalette').then((m) => ({ default: m.CommandPalette })));
const ShareExportModal = React.lazy(() => import('./ShareExportModal').then((m) => ({ default: m.ShareExportModal })));

export const LAZY_VIEW_FALLBACK = <div className="card" style={{ margin: 24, color: 'var(--muted)', textAlign: 'center' }}>Loading...</div>;
const SHEET_ACTION_STYLE: React.CSSProperties = { minHeight: 44, justifyContent: 'flex-start' };

export function safeHttpsUrl(raw?: string | null): string | null {
  if (!raw) return null;
  try { const u = new URL(raw); return u.protocol === 'https:' ? u.toString() : null; } catch { return null; }
}

export class LazyLoadBoundary extends React.Component<{ children: React.ReactNode; onDismiss?: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="card" role="alert" style={{ margin: 24, padding: 16, textAlign: 'center', color: 'var(--muted)' }}>
        <p style={{ margin: '0 0 10px' }}>Unable to load this view. Reload to fetch the latest version.</p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => window.location.reload()}>Reload</button>
          {this.props.onDismiss && <button type="button" className="btn btn-sm" onClick={this.props.onDismiss}>Dismiss</button>}
        </div>
      </div>
    );
  }
}

export function StudioNoticeBanner({ notice, onDismiss }: { notice: string | null; onDismiss: () => void }) {
  if (!notice) return null;
  return (
    <div className="no-print" style={{ padding: '7px 20px', background: 'var(--surface-subtle)', borderBottom: '1px solid var(--border)', fontSize: 12.5, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
      <span>{notice}</span>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onDismiss}>Dismiss</button>
    </div>
  );
}

export interface StudioSteerDockProps {
  councilId: string;
  steerText: string;
  steerPiiState: SteerPiiState | null;
  onSteerTextChange: (value: string) => void;
  onDismissPii: () => void;
  onSubmitSteer: (message: string, bypassPiiGuard?: boolean) => Promise<void> | void;
  onHandleSteer: (e: FormEvent) => Promise<void> | void;
}

export function StudioSteerDock(props: StudioSteerDockProps) {
  const { councilId, steerText, steerPiiState, onSteerTextChange, onDismissPii, onSubmitSteer, onHandleSteer } = props;
  return (
    <div className="steer-dock no-print">
      {steerPiiState && steerPiiState.councilId === councilId && steerPiiState.message === steerText.trim() && (
        <div role="alert" style={{ maxWidth: 820, margin: '0 auto 8px', padding: '8px 12px', borderRadius: 8, background: 'var(--warn-bg)', border: '1px solid var(--warn)', fontSize: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <span>
            <strong>Secret/PII Guard:</strong> {steerPiiState.matches.map((m) => `${m.label} (${m.preview})`).join(', ')}
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => { const clean = redactSensitiveData(steerPiiState.message).redacted; onSteerTextChange(clean); onDismissPii(); void onSubmitSteer(clean); }}
            >
              Redact &amp; Steer
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void onSubmitSteer(steerPiiState.message, true)}>Send Anyway</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onDismissPii}>Dismiss</button>
          </div>
        </div>
      )}
      <form className="steer-form" onSubmit={(e) => void onHandleSteer(e)}>
        <input
          value={steerText}
          onChange={(e) => { onSteerTextChange(e.target.value); onDismissPii(); }}
          placeholder="Steer the council, add a constraint, or ask for a revision..."
        />
        <button type="submit" className="btn btn-primary btn-sm" disabled={!steerText.trim()}>
          <Send size={13} />
          Steer
        </button>
      </form>
    </div>
  );
}

export interface StudioOverlaysProps {
  activeView: StudioActiveView;
  activeCouncil: Council | null;
  councils: Council[];
  projects: Project[];
  theme: 'light' | 'dark';
  sidebarCollapsed: boolean;
  canAcceptActiveDraft: boolean;
  mobileExportSheetOpen: boolean;
  gdocBusy: boolean;
  cmdkOpen: boolean;
  accessOpen: boolean;
  user: Pick<SessionUser, 'email' | 'isAdmin'>;
  authHeaders: Record<string, string>;
  shareModal: ShareModalState | null;
  onSetSidebarCollapsed: (collapsed: boolean) => void;
  onSetActiveView: (view: StudioActiveView) => void;
  onSelectCouncil: (id: string) => void;
  onClearSelectedCouncil: () => void;
  onSelectProject: (id: string | null) => void;
  onToggleInspector: () => void;
  onSetMobileExportSheetOpen: (open: boolean) => void;
  onAccept: () => Promise<void> | void;
  onDownloadExport: (format: 'md' | 'pdf', mode: 'executive' | 'dossier') => Promise<void> | void;
  onCopyBrief: () => Promise<void> | void;
  onShareModalChange: (modal: ShareModalState | null) => void;
  onExportGoogleDoc: (exportMode?: 'create_new', targetCouncilId?: string) => Promise<void>;
  onPrintBrief: () => void;
  onCloseCmdk: () => void;
  onToggleTheme: () => void;
  onCloseAccess: () => void;
}

export function StudioOverlays(props: StudioOverlaysProps) {
  const {
    activeView, activeCouncil, councils, projects, theme, sidebarCollapsed, canAcceptActiveDraft,
    mobileExportSheetOpen, gdocBusy, cmdkOpen, accessOpen, user, authHeaders, shareModal,
    onSetSidebarCollapsed, onSetActiveView, onSelectCouncil, onClearSelectedCouncil, onSelectProject,
    onToggleInspector, onSetMobileExportSheetOpen, onAccept, onDownloadExport, onCopyBrief,
    onShareModalChange, onExportGoogleDoc, onPrintBrief, onCloseCmdk, onToggleTheme, onCloseAccess,
  } = props;
  const googleDocUrl = safeHttpsUrl(activeCouncil?.googleDoc?.url);

  return (
    <>
      {sidebarCollapsed && (
        <MobileBottomBar
          activeView={activeView}
          hasActiveCouncil={Boolean(activeCouncil && activeView === 'council')}
          canAccept={canAcceptActiveDraft}
          hasInspector={Boolean(activeCouncil && activeView === 'council')}
          onOpenThreads={() => { onSetMobileExportSheetOpen(false); onSetSidebarCollapsed(false); }}
          onNewCouncil={() => { onSetActiveView('composer'); onClearSelectedCouncil(); onSetMobileExportSheetOpen(false); if (window.innerWidth <= 820) onSetSidebarCollapsed(true); }}
          onOpenInspector={() => { onSetMobileExportSheetOpen(false); onToggleInspector(); }}
          onOpenExport={() => onSetMobileExportSheetOpen(true)}
          onAccept={() => { if (canAcceptActiveDraft) void onAccept(); }}
        />
      )}

      <BottomSheet
        open={mobileExportSheetOpen && activeView === 'council' && Boolean(activeCouncil)}
        title="Export & Share"
        subtitle={activeCouncil?.title}
        onClose={() => onSetMobileExportSheetOpen(false)}
      >
        {activeCouncil && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {[
              { key: 'pdf-exec', icon: <FileText size={16} aria-hidden="true" />, label: 'Executive Brief (.pdf)', onClick: () => void onDownloadExport('pdf', 'executive') },
              { key: 'md-exec', icon: <FileText size={16} aria-hidden="true" />, label: 'Executive Brief (.md)', onClick: () => void onDownloadExport('md', 'executive') },
              { key: 'pdf-dos', icon: <Download size={16} aria-hidden="true" />, label: 'Full Dossier (.pdf)', onClick: () => void onDownloadExport('pdf', 'dossier') },
              { key: 'md-dos', icon: <Download size={16} aria-hidden="true" />, label: 'Full Dossier (.md)', onClick: () => void onDownloadExport('md', 'dossier') },
              { key: 'copy', icon: <Copy size={16} aria-hidden="true" />, label: 'Copy Brief Markdown', onClick: () => void onCopyBrief() },
              {
                key: 'share',
                icon: <Link2 size={16} aria-hidden="true" />,
                label: 'Expiring Share Link & Decision Card',
                disabled: activeCouncil.dataClass === 'confidential',
                title: activeCouncil.dataClass === 'confidential' ? 'Share links are disabled for Confidential councils' : undefined,
                onClick: () => { onSetMobileExportSheetOpen(false); onShareModalChange({ mode: 'share', councilId: activeCouncil.id }); },
              },
              {
                key: 'gdoc',
                icon: <FileText size={16} aria-hidden="true" />,
                label: gdocBusy ? 'Exporting Google Doc...' : activeCouncil.googleDoc ? 'Update Google Doc' : 'Export to Google Docs',
                disabled: gdocBusy,
                onClick: () => void onExportGoogleDoc(),
              },
              { key: 'print', icon: <Printer size={16} aria-hidden="true" />, label: 'Print Brief', onClick: () => { onSetMobileExportSheetOpen(false); onPrintBrief(); } },
            ].map((item) => (
              <button key={item.key} type="button" className="btn" style={SHEET_ACTION_STYLE} disabled={item.disabled} title={item.title} onClick={item.onClick}>
                {item.icon} {item.label}
              </button>
            ))}
            {googleDocUrl && (
              <a href={googleDocUrl} target="_blank" rel="noopener noreferrer" className="btn" style={{ ...SHEET_ACTION_STYLE, textDecoration: 'none' }} onClick={() => onSetMobileExportSheetOpen(false)}>
                <ExternalLink size={16} aria-hidden="true" /> Open Linked Google Doc
              </a>
            )}
          </div>
        )}
      </BottomSheet>

      {cmdkOpen && (
        <LazyLoadBoundary onDismiss={onCloseCmdk}>
          <Suspense fallback={null}>
            <CommandPalette
              open onClose={onCloseCmdk} councils={councils} projects={projects} theme={theme}
              onSelectCouncil={onSelectCouncil} onSelectProject={onSelectProject}
              onNewCouncil={() => onSetActiveView('composer')} onOpenAnalytics={() => onSetActiveView('analytics')}
              onOpenSettings={() => onSetActiveView('settings')} onToggleTheme={onToggleTheme}
            />
          </Suspense>
        </LazyLoadBoundary>
      )}
      {accessOpen && user.isAdmin && (
        <LazyLoadBoundary onDismiss={onCloseAccess}>
          <Suspense fallback={null}>
            <AdminAccessModal open onClose={onCloseAccess} authHeaders={authHeaders} currentUserEmail={user.email} />
          </Suspense>
        </LazyLoadBoundary>
      )}
      {activeCouncil && shareModal && shareModal.councilId === activeCouncil.id && (
        <LazyLoadBoundary onDismiss={() => onShareModalChange(null)}>
          <Suspense fallback={null}>
            <ShareExportModal open mode={shareModal.mode} council={activeCouncil} authHeaders={authHeaders}
              conflict={shareModal.conflict} onCreateNewDocCopy={() => onExportGoogleDoc('create_new', shareModal.councilId)} onClose={() => onShareModalChange(null)} />
          </Suspense>
        </LazyLoadBoundary>
      )}
    </>
  );
}
