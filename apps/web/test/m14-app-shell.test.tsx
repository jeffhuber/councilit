import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StudioOverlays, StudioSteerDock } from '../src/components/StudioOverlays';
import { StudioTopbar } from '../src/components/StudioTopbar';

const APP_TSX_PATH = resolve(import.meta.dirname, '../src/App.tsx');
const OVERLAYS_TSX_PATH = resolve(import.meta.dirname, '../src/components/StudioOverlays.tsx');
const TOPBAR_TSX_PATH = resolve(import.meta.dirname, '../src/components/StudioTopbar.tsx');
const LAZY_COMPONENTS = [
  'AdminAccessModal',
  'BootstrapWizard',
  'CommandPalette',
  'DemoShowcaseView',
  'SettingsView',
  'ShareExportModal',
  'SharedBriefView',
] as const;
const OVERLAY_LAZY_SET = new Set<string>(['AdminAccessModal', 'CommandPalette', 'ShareExportModal']);

describe('App.tsx Lazy Splitting, Mobile Shell & Sign-Out Cleanup (M14.3m + M14.2c)', () => {
  const src = readFileSync(APP_TSX_PATH, 'utf8');
  const overlaysSrc = readFileSync(OVERLAYS_TSX_PATH, 'utf8');

  it('lazy-loads all 7 secondary views/modals with React.lazy and avoids eager value imports', () => {
    for (const name of LAZY_COMPONENTS) {
      const inOverlays = OVERLAY_LAZY_SET.has(name);
      const targetSrc = inOverlays ? overlaysSrc : src;
      const prefix = inOverlays ? '\\./' : '\\./components/';
      const lazyRe = new RegExp(
        `const\\s+${name}\\s*=\\s*React\\.lazy\\(\\s*\\(\\)\\s*=>\\s*import\\(['"]${prefix}${name}['"]\\)\\.then\\([^\\n]*default:\\s*m\\.${name}`,
      );
      expect(targetSrc, `${name} should be defined via React.lazy`).toMatch(lazyRe);
      expect(src, `${name} must not have an eager value import`).not.toMatch(
        new RegExp(`^import\\s+(?!type\\b)[^\\n]*from\\s+['"]\\./components/${name}['"];?$`, 'm'),
      );
      expect(overlaysSrc, `${name} must not have an eager value import in StudioOverlays`).not.toMatch(
        new RegExp(`^import\\s+(?!type\\b)[^\\n]*from\\s+['"]\\./${name}['"];?$`, 'm'),
      );
    }
    expect(src).toMatch(/import\s+type\s+\{\s*GoogleDocConflict\s*\}\s+from\s+['"]\.\/components\/ShareExportModal['"]/);
    expect(overlaysSrc).toMatch(/function\s+safeHttpsUrl\(/);
  });

  it('wraps lazy views and conditionally mounted modals in LazyLoadBoundary + Suspense', () => {
    expect(overlaysSrc).toContain('class LazyLoadBoundary extends React.Component');
    expect(src).toContain('<LazyLoadBoundary><Suspense fallback={LAZY_VIEW_FALLBACK}><SharedBriefView');
    expect(src).toContain('<LazyLoadBoundary><Suspense fallback={LAZY_VIEW_FALLBACK}><DemoShowcaseView');
    expect(src).toMatch(/<Suspense fallback=\{LAZY_VIEW_FALLBACK\}>\s*<BootstrapWizard/);
    expect(src).toMatch(/<Suspense fallback=\{LAZY_VIEW_FALLBACK\}>\s*<SettingsView/);
    expect(overlaysSrc).toMatch(/\{cmdkOpen\s*&&\s*\(\s*<LazyLoadBoundary[^\n]*>\s*<Suspense fallback=\{null\}>\s*<CommandPalette/);
    expect(overlaysSrc).toMatch(/\{accessOpen\s*&&\s*user\.isAdmin\s*&&\s*\(\s*<LazyLoadBoundary[^\n]*>\s*<Suspense fallback=\{null\}>\s*<AdminAccessModal/);
    expect(overlaysSrc).toMatch(/shareModal\.councilId === activeCouncil\.id\s*&&\s*\(\s*<LazyLoadBoundary[^\n]*>\s*<Suspense fallback=\{null\}>\s*<ShareExportModal/);
  });

  it('clears PENDING_EVIDENCE_STORAGE_KEY alongside draft and invite keys on sign-out', () => {
    expect(src).toMatch(/import\s+\{[^}]*PENDING_EVIDENCE_STORAGE_KEY[^}]*\}\s+from\s+['"]\.\/components\/LandingView['"]/);
    const signOutStart = src.indexOf('const handleSignOut = async () =>');
    expect(signOutStart).toBeGreaterThan(-1);
    const signOutBlock = src.slice(signOutStart, src.indexOf('const handleMagicLinkRequest', signOutStart));
    expect(signOutBlock).toContain('sessionStorage.removeItem(PENDING_DRAFT_STORAGE_KEY)');
    expect(signOutBlock).toContain('sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY)');
    expect(signOutBlock).toContain('sessionStorage.removeItem(PENDING_EVIDENCE_STORAGE_KEY)');
  });

  it('wires MobileBottomBar and mobile Export & Share BottomSheet with authorized accept eligibility', () => {
    expect(overlaysSrc).toContain("from './MobileBottomBar'");
    expect(overlaysSrc).toContain("from './BottomSheet'");
    expect(src).toContain('user.isAdmin || Boolean(user.finalizeWorkspaces?.includes(activeCouncil.workspaceId))');
    expect(src).toContain("activeCouncil.status !== 'accepted'");
    expect(src).toContain('canAcceptActiveDraft={canAcceptActiveDraft}');
    expect(readFileSync(TOPBAR_TSX_PATH, 'utf8')).toContain('disabled={!canAcceptActiveDraft}');
    expect(overlaysSrc).toMatch(/\{sidebarCollapsed\s*&&\s*\(\s*<MobileBottomBar/);
    expect(overlaysSrc).toContain('canAccept={canAcceptActiveDraft}');
    expect(overlaysSrc).toContain('onOpenExport={() => onSetMobileExportSheetOpen(true)}');
    expect(overlaysSrc).toContain('<BottomSheet');
    expect(overlaysSrc).toContain('title="Export & Share"');
    expect(overlaysSrc).toContain('minHeight: 44');
    for (const label of ['Executive Brief (.pdf)', 'Executive Brief (.md)', 'Copy Brief Markdown', 'Expiring Share Link & Decision Card', 'Export to Google Docs', 'Print Brief']) {
      expect(overlaysSrc).toContain(label);
    }
  });

  it('preserves PR #79 chair recovery controls and browser-safe shared imports', () => {
    expect(src).toContain("action: 'retry_assignment' | 'reassign_chair' | 'open_critique'");
    expect(src).toContain('budgetCapUsd?: number');
    expect(src).not.toMatch(/import\s+(?!type\b)[^;]*\s+from\s+['"]@councilit\/shared['"]/);
    expect(overlaysSrc).not.toMatch(/import\s+(?!type\b)[^;]*\s+from\s+['"]@councilit\/shared['"]/);
  });

  it('renders StudioTopbar status, export menu, and safe Google Doc links', () => {
    const noop = () => {};
    const council = { id: 'CI-TOP1', title: 'Topbar Test', status: 'ready_to_accept', archived: true, paused: false, dataClass: 'confidential', googleDoc: { url: 'javascript:alert(1)' }, drafts: [{ version: 2, artifactHtml: '<p>hi</p>' }] } as never;
    const html = renderToStaticMarkup(React.createElement(StudioTopbar, {
      activeView: 'council', activeCouncil: council, displayedDraft: (council as { drafts: never[] }).drafts[0], latestDraft: (council as { drafts: never[] }).drafts[0],
      viewingLatestDraft: true, canFinalizeActiveCouncil: false, canAcceptActiveDraft: false, sidebarCollapsed: true, onOpenSidebar: noop, powerUserMode: true,
      exportOpen: true, onToggleExport: noop, onCloseExport: noop, ownerKey: '', onNotice: noop, gdocBusy: false, archiving: false, inspectorOpen: false, onToggleInspector: noop,
      onDownloadExport: noop, onCopyBrief: noop, onOpenShare: noop, onExportGoogleDoc: noop, onPrintBrief: noop, onToggleArchive: noop, onTogglePause: noop, onAccept: noop,
    }));
    expect(html).toContain('Topbar Test');
    expect(html).toContain('Ready to Accept');
    expect(html).toContain('Archived');
    expect(html).toContain('Interactive Prototype (.html)');
    expect(html).toContain('Accept v2');
    expect(html).not.toContain('Open Linked Google Doc');
  });

  it('renders StudioOverlays export sheet safely and StudioSteerDock PII guard', () => {
    const noop = () => {};
    const council = { id: 'CI-OV1', title: 'Overlay Test', status: 'ready_to_accept', dataClass: 'confidential', googleDoc: { url: 'javascript:alert(1)' }, drafts: [] } as never;
    const overlayHtml = renderToStaticMarkup(React.createElement(StudioOverlays, {
      activeView: 'council', activeCouncil: council, councils: [], projects: [], theme: 'light', sidebarCollapsed: true, canAcceptActiveDraft: true,
      mobileExportSheetOpen: true, gdocBusy: false, cmdkOpen: false, accessOpen: false, user: { email: 'owner@example.com', isAdmin: true }, authHeaders: {}, shareModal: null,
      onSetSidebarCollapsed: noop, onSetActiveView: noop, onSelectCouncil: noop, onClearSelectedCouncil: noop, onSelectProject: noop, onToggleInspector: noop,
      onSetMobileExportSheetOpen: noop, onAccept: noop, onDownloadExport: noop, onCopyBrief: noop, onShareModalChange: noop, onExportGoogleDoc: async () => {},
      onPrintBrief: noop, onCloseCmdk: noop, onToggleTheme: noop, onCloseAccess: noop,
    }));
    expect(overlayHtml).toContain('Export &amp; Share');
    expect(overlayHtml).toContain('Executive Brief (.pdf)');
    expect(overlayHtml).not.toContain('Open Linked Google Doc');
    const steerHtml = renderToStaticMarkup(React.createElement(StudioSteerDock, {
      councilId: 'CI-OV1', steerText: 'key sk-1234', onSteerTextChange: noop, onDismissPii: noop, onSubmitSteer: noop, onHandleSteer: noop,
      steerPiiState: { councilId: 'CI-OV1', message: 'key sk-1234', matches: [{ field: 'steer', kind: 'api_key', label: 'API Key', preview: 'sk-***' }] },
    }));
    expect(steerHtml).toContain('Secret/PII Guard:');
    expect(steerHtml).toContain('Redact &amp; Steer');
  });
});
