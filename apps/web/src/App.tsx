import React, { Suspense, useEffect, useRef, useState } from 'react';
import type { Council, CouncilDeltaSummary, DecisionImpact } from '@councilit/shared';
import { AnalyticsView, DecisionCanvas, type CouncilDiagnostics, type CouncilSubTab } from './components/DecisionCanvas';
import { InspectorDrawer } from './components/InspectorDrawer';
import { LandingView, PENDING_DRAFT_STORAGE_KEY, PENDING_EVIDENCE_STORAGE_KEY, PENDING_INVITE_STORAGE_KEY, type InvitePreview } from './components/LandingView';
import { NewCouncilComposer } from './components/NewCouncilComposer';
import type { GoogleDocConflict } from './components/ShareExportModal';
import { Sidebar } from './components/Sidebar';
import { LAZY_VIEW_FALLBACK, LazyLoadBoundary, safeHttpsUrl, StudioNoticeBanner, StudioOverlays, StudioSteerDock } from './components/StudioOverlays';
import { StudioTopbar, type StudioActiveView } from './components/StudioTopbar';
import { useCouncilActions, type SteerPiiState } from './hooks/useCouncilActions';
import { useStudioData } from './hooks/useStudioData';
import { isCookieAuth, useStudioSession } from './hooks/useStudioSession';

const BootstrapWizard = React.lazy(() => import('./components/BootstrapWizard').then((m) => ({ default: m.BootstrapWizard })));
const DemoShowcaseView = React.lazy(() => import('./components/DemoShowcaseView').then((m) => ({ default: m.DemoShowcaseView })));
const SettingsView = React.lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const SharedBriefView = React.lazy(() => import('./components/SharedBriefView').then((m) => ({ default: m.SharedBriefView })));

type ActiveView = StudioActiveView;
const viewFromPath = (p: string): ActiveView => (p === '/settings' ? 'settings' : p === '/analytics' ? 'analytics' : 'composer');

export function App() {
  if (window.location.pathname.startsWith('/s/')) {
    const match = window.location.pathname.match(/^\/s\/([^/]+)\/?$/);
    let token = match ? match[1] : '';
    try { token = decodeURIComponent(token); } catch { token = ''; }
    return <LazyLoadBoundary><Suspense fallback={LAZY_VIEW_FALLBACK}><SharedBriefView token={token} /></Suspense></LazyLoadBoundary>;
  }
  if (window.location.pathname === '/demo' || window.location.pathname.startsWith('/demo/')) {
    return <LazyLoadBoundary><Suspense fallback={LAZY_VIEW_FALLBACK}><DemoShowcaseView /></Suspense></LazyLoadBoundary>;
  }
  return <StudioApp />;
}

function StudioApp() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    localStorage.getItem('councilit_theme') === 'dark' ? 'dark' : 'light',
  );
  const [showKeyLogin, setShowKeyLogin] = useState(false);
  const [bypassBootstrap, setBypassBootstrap] = useState(false);
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null);
  const [powerUserPref, setPowerUserPref] = useState<boolean | null>(() => {
    try {
      const saved = localStorage.getItem('councilit_power_user');
      return saved === 'true' ? true : saved === 'false' ? false : null;
    } catch { return null; }
  });
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDraftIdx, setSelectedDraftIdx] = useState<number | null>(null);
  const [activeView, setActiveView] = useState<ActiveView>(() => viewFromPath(window.location.pathname));
  const [subTab, setSubTab] = useState<CouncilSubTab>('canvas');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.innerWidth <= 820);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [mobileExportSheetOpen, setMobileExportSheetOpen] = useState(false);
  const [shareModal, setShareModal] = useState<{ mode: 'share' | 'conflict'; councilId: string; conflict?: GoogleDocConflict } | null>(null);
  const [runningRubricIds, setRunningRubricIds] = useState<Record<string, boolean>>({});
  const runningRubricRef = useRef<Set<string>>(new Set());
  const pendingDeepLinkRef = useRef<string | null>(
    (() => {
      const q = new URLSearchParams(window.location.search).get('council')?.trim() || null;
      if (q) { try { sessionStorage.setItem('councilit_pending_council', q); } catch { /* ignore */ } return q; }
      try { return sessionStorage.getItem('councilit_pending_council'); } catch { return null; }
    })(),
  );
  const [steerText, setSteerText] = useState('');
  const [steerPiiState, setSteerPiiState] = useState<SteerPiiState | null>(null);
  const [activeDiagnostics, setActiveDiagnostics] = useState<CouncilDiagnostics | null>(null);
  const [activeCouncilDelta, setActiveCouncilDelta] = useState<CouncilDeltaSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const {
    ownerKey, setOwnerKey, magicEmail, setMagicEmail, magicBusy, magicNotice, setMagicNotice,
    inviteCode, user, userQuota, pendingDraft, setPendingDraft, authLoaded, capabilities,
    workspace, workspaceRef, projects, councils, setCouncils, councilsRef, runnerOnline,
    leaderboard, roiSummary, categoryFilter, setCategoryFilter, windowFilter, setWindowFilter,
    scopeFilter, setScopeFilter, globalOptIn, setGlobalOptIn, optedInWorkspaceCount,
    authHeaders, authHeadersRef, loadSession, refreshQuota, loadData, loadDataRef,
    switchWorkspace, resetSession, requestMagicLink,
  } = useStudioSession({ selectedId, activeView, setSelectedId, setNotice });

  const powerUserMode = powerUserPref ?? (Boolean(user?.isAdmin) || !userQuota);
  const handleTogglePowerUserMode = (enabled: boolean) => {
    setPowerUserPref(enabled);
    try { localStorage.setItem('councilit_power_user', String(enabled)); } catch { /* ignore */ }
  };

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('councilit_theme', theme);
  }, [theme]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdkOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setExportOpen(false);
      }
    };
    const onResize = () => {
      if (window.innerWidth <= 820) setSidebarCollapsed(true);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const p = window.location.pathname;
      if (p === '/settings') setActiveView('settings');
      else if (p === '/analytics') setActiveView('analytics');
      else if ((e.state as { view?: string } | null)?.view === 'council' && selectedIdRef.current) setActiveView('council');
      else setActiveView('composer');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    const target = activeView === 'settings' ? '/settings' : activeView === 'analytics' ? '/analytics' : '/';
    const cur = window.location.pathname;
    const qs = target === '/' && pendingDeepLinkRef.current ? window.location.search : '';
    if (cur !== target && (target !== '/' || cur === '/settings' || cur === '/analytics')) {
      window.history.pushState({ view: activeView }, '', `${target}${qs}`);
    } else if (cur === target && (window.history.state as { view?: string } | null)?.view !== activeView) {
      window.history.replaceState({ view: activeView }, '', `${target}${qs}`);
    }
  }, [activeView]);

  useEffect(() => {
    if (user || !inviteCode) { setInvitePreview(null); return; }
    let cancelled = false;
    void fetch(`/api/invites/preview?code=${encodeURIComponent(inviteCode)}`, { credentials: 'include' })
      .then(async (r) => (r.ok ? ((await r.json()) as InvitePreview) : null))
      .then((data) => { if (!cancelled && data) setInvitePreview(data); })
      .catch(() => { if (!cancelled) setInvitePreview(null); });
    return () => { cancelled = true; };
  }, [user, inviteCode]);

  useEffect(() => {
    const targetId = pendingDeepLinkRef.current;
    if (!user || !targetId) return;
    pendingDeepLinkRef.current = null;
    try { sessionStorage.removeItem('councilit_pending_council'); } catch { /* ignore */ }
    const cleanUrl = (v: ActiveView) => window.history.replaceState({ view: v }, '', v === 'settings' ? '/settings' : v === 'analytics' ? '/analytics' : '/');
    const selectLinked = (c: Council) => {
      if (c.workspaceId !== workspaceRef.current) {
        switchWorkspace(c.workspaceId, [c]); setActiveProjectId(null); setSteerText(''); setSteerPiiState(null);
      } else {
        setCouncils((prev) => (prev.some((x) => x.id === c.id) ? prev : [c, ...prev]));
      }
      setSelectedId(c.id); setSelectedDraftIdx(null); setActiveView('council'); setSubTab('canvas'); cleanUrl('council');
    };
    const existing = councilsRef.current.find((c) => c.id === targetId);
    if (existing) { selectLinked(existing); return; }
    let cancelled = false;
    void fetch(`/api/councils/${encodeURIComponent(targetId)}`, { headers: authHeadersRef.current, credentials: 'include' })
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) { cleanUrl(activeView); setNotice(res.status === 403 ? 'No access to linked council workspace.' : 'Linked council not found.'); return; }
        const { council } = (await res.json()) as { council: Council };
        if (cancelled) return;
        if (!user.allowedWorkspaces.includes(council.workspaceId)) { cleanUrl(activeView); setNotice('No access to linked council workspace.'); return; }
        selectLinked(council);
      })
      .catch(() => { if (!cancelled) { cleanUrl(activeView); setNotice('Unable to open linked council.'); } });
    return () => { cancelled = true; };
  }, [user]);

  useEffect(() => {
    setMobileExportSheetOpen(false);
  }, [activeView, selectedId, workspace]);

  const activeCouncil = councils.find((c) => c.id === selectedId) ?? null;

  useEffect(() => {
    if (!user || !activeCouncil) {
      setActiveDiagnostics(null);
      setActiveCouncilDelta(null);
      return;
    }
    let cancelled = false;
    setActiveDiagnostics(null);
    setActiveCouncilDelta(null);
    void fetch(`/api/councils/${encodeURIComponent(activeCouncil.id)}`, {
      headers: authHeadersRef.current,
      credentials: 'include',
    })
      .then(async (res) => {
        if (cancelled || !res.ok) return;
        const data = (await res.json()) as { diagnostics?: CouncilDiagnostics; councilDelta?: CouncilDeltaSummary };
        if (!cancelled) {
          setActiveDiagnostics(data.diagnostics ?? null);
          setActiveCouncilDelta(data.councilDelta ?? null);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [user, activeCouncil?.id, activeCouncil?.updatedAt]);
  const latestDraft = activeCouncil ? activeCouncil.drafts[activeCouncil.drafts.length - 1] ?? null : null;
  const displayedDraft = activeCouncil && activeCouncil.drafts.length > 0
    ? activeCouncil.drafts[
        selectedDraftIdx !== null && selectedDraftIdx < activeCouncil.drafts.length
          ? selectedDraftIdx
          : activeCouncil.drafts.length - 1
      ]
    : null;
  const viewingLatestDraft = Boolean(
    displayedDraft &&
      latestDraft &&
      activeCouncil &&
      displayedDraft.draftHash === latestDraft.draftHash &&
      displayedDraft.briefRevision === activeCouncil.briefRevision,
  );
  const canFinalizeActiveCouncil = Boolean(
    user && activeCouncil && (user.isAdmin || Boolean(user.finalizeWorkspaces?.includes(activeCouncil.workspaceId))),
  );
  const canAcceptActiveDraft = Boolean(
    activeCouncil && displayedDraft && viewingLatestDraft && activeCouncil.status !== 'accepted' && activeCouncil.status !== 'killed' && canFinalizeActiveCouncil,
  );
  const isActivelyRunning = Boolean(
    activeCouncil &&
      !activeCouncil.paused &&
      (activeCouncil.status === 'round1_blind' ||
        activeCouncil.status === 'synthesizing' ||
        activeCouncil.status === 'critiquing' ||
        activeCouncil.status === 'revising'),
  );

  useEffect(() => {
    if (!user || !isActivelyRunning || isCookieAuth(user.authMethod)) return;
    const timer = setInterval(() => void loadDataRef.current(), 4000);
    return () => clearInterval(timer);
  }, [user, isActivelyRunning]);

  const {
    archivingIds, handleCreateCouncil, handleCreateProject, handleDeleteProject,
    handleMoveProject, handleToggleArchive, handleFollowUp,
  } = useStudioData({
    activeCouncil, activeProjectId, workspace, workspaceRef, authHeaders,
    setCouncils, setSelectedId, setSelectedDraftIdx, setActiveView, setSubTab, setActiveProjectId, setNotice, loadData,
  });

  const handleRecoverChair = async (action: 'retry_assignment' | 'reassign_chair' | 'open_critique', chair?: string, budgetCapUsd?: number) => {
    if (!activeCouncil) return;
    const needsPaidOptIn = action === 'reassign_chair' && chair === 'hub-chair' && (!activeCouncil.allowPaidCloudSeats || activeCouncil.budgetCapUsd <= 0);
    const body: Record<string, unknown> = { action, expectedBriefRevision: activeCouncil.briefRevision, ...(chair ? { chair } : {}) };
    if (needsPaidOptIn) {
      const cap = budgetCapUsd ?? (activeCouncil.budgetCapUsd > 0 ? activeCouncil.budgetCapUsd : 10);
      if (!window.confirm(`Enable paid Built-in Hub Chair with a $${cap.toFixed(2)} spend cap to resume this council?`)) return;
      body.allowPaidCloudSeats = true;
      body.budgetCapUsd = cap;
    } else if (budgetCapUsd !== undefined && budgetCapUsd > activeCouncil.budgetCapUsd) {
      if (!window.confirm(`Raise council spend cap from $${activeCouncil.budgetCapUsd.toFixed(2)} to $${budgetCapUsd.toFixed(2)} and retry?`)) return;
      body.budgetCapUsd = budgetCapUsd;
    }
    const res = await fetch(`/api/councils/${encodeURIComponent(activeCouncil.id)}/recover`, {
      method: 'POST', headers: authHeaders, credentials: 'include', body: JSON.stringify(body),
    });
    if (res.ok) {
      setNotice(action === 'open_critique' ? 'Opened Round-2 peer critique on current draft.' : 'Chair assignment recovered without restarting Round 1.');
      await loadData();
    } else {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setNotice(err.error || 'Recovery action failed.');
    }
  };

  const {
    gdocBusy, handleUnseal, submitSteer, handleSteer, handleAccept, handleBlindVote,
    handleRecordRetro, handleVerifyCrux, handleDownloadExport, handleCopyBrief, handleExportGoogleDoc,
  } = useCouncilActions({
    activeCouncil, displayedDraft, viewingLatestDraft, canAcceptActiveDraft,
    workspace, workspaceRef, selectedIdRef, authHeaders, ownerKey, steerText,
    setSteerText, setSteerPiiState, setNotice, setExportOpen, setMobileExportSheetOpen, setShareModal,
    safeHttpsUrl, loadData,
  });

  const handleRecordDecisionImpact = async (impact: DecisionImpact) => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    const councilId = activeCouncil.id;
    try {
      const res = await fetch(`/api/councils/${encodeURIComponent(councilId)}/decision-impact`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify({ impact }),
      });
      if (workspaceRef.current !== reqWorkspace) return;
      const data = (await res.json().catch(() => ({}))) as { council?: Council; error?: string };
      if (!res.ok) {
        setNotice(data.error ?? 'Could not save decision impact.');
        return;
      }
      if (data.council) {
        const updated = data.council;
        setCouncils((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      } else {
        await loadDataRef.current();
      }
    } catch {
      if (workspaceRef.current === reqWorkspace) setNotice('Unable to reach Council It Hub API.');
    }
  };

  const handleRunRubricJudge = async (allowPaidOverride?: boolean) => {
    if (!activeCouncil || activeCouncil.status !== 'accepted') return;
    const councilId = activeCouncil.id;
    if (runningRubricRef.current.has(councilId)) return;
    const reqWorkspace = workspace;
    const latestCouncil = councilsRef.current.find((c) => c.id === councilId) ?? activeCouncil;
    const hasExistingRubric = (latestCouncil.evaluations ?? []).some(
      (e) => e.evaluatorType === 'cross_vendor_rubric' && Boolean(e.scores),
    );
    runningRubricRef.current.add(councilId);
    setRunningRubricIds((prev) => ({ ...prev, [councilId]: true }));
    try {
      const res = await fetch(`/api/councils/${encodeURIComponent(councilId)}/rubric-judge`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify({
          allowPaidCloudSeats: allowPaidOverride ? true : undefined,
          force: hasExistingRubric,
        }),
      });
      type RubricJudgeResponse = {
        council?: Council;
        result?: { evaluatedSeats?: number; judgeModels?: string[]; skipped?: string };
        error?: string;
        message?: string;
      };
      const isJson = Boolean(res.headers.get('content-type')?.includes('application/json'));
      let data: RubricJudgeResponse | null = null;
      if (isJson) {
        try {
          const parsed: unknown = await res.json();
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            data = parsed as RubricJudgeResponse;
          }
        } catch {
          data = null;
        }
      }
      if (workspaceRef.current !== reqWorkspace) return;
      if (!res.ok) {
        setNotice(data?.message ?? data?.error ?? `Cross-vendor rubric judge failed (HTTP ${res.status}).`);
        return;
      }
      if (!data) {
        setNotice('Cross-vendor rubric judge returned an invalid response.');
        return;
      }
      if (data.council) {
        const updated = data.council;
        setCouncils((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      }
      if (data.result?.skipped) {
        setNotice(`Cross-vendor rubric skipped: ${data.result.skipped}.`);
      } else if (typeof data.result?.evaluatedSeats === 'number') {
        const n = data.result.evaluatedSeats;
        setNotice(
          n > 0
            ? `Cross-vendor rubric complete (${n} seat${n === 1 ? '' : 's'} scored).`
            : 'Cross-vendor rubric finished with no new scores recorded.',
        );
      } else {
        setNotice(data.message ?? 'Cross-vendor rubric evaluation completed.');
      }
      await loadDataRef.current();
    } catch {
      if (workspaceRef.current === reqWorkspace) setNotice('Unable to reach Council It Hub API.');
    } finally {
      runningRubricRef.current.delete(councilId);
      setRunningRubricIds((prev) => {
        if (!prev[councilId]) return prev;
        const next = { ...prev };
        delete next[councilId];
        return next;
      });
    }
  };

  const handleSignOut = async () => {
    await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
    try {
      sessionStorage.removeItem(PENDING_DRAFT_STORAGE_KEY);
      sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY);
      sessionStorage.removeItem(PENDING_EVIDENCE_STORAGE_KEY);
    } catch { /* ignore */ }
    resetSession();
    setMobileExportSheetOpen(false);
    setBypassBootstrap(false);
  };

  const handleMagicLinkRequest = requestMagicLink;

  if (!authLoaded) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', color: 'var(--muted)', fontSize: 13.5 }}>
        Loading Council It Studio...
      </div>
    );
  }

  if (!user) {
    if (capabilities?.needsBootstrap === true && !bypassBootstrap) {
      return (
        <LazyLoadBoundary onDismiss={() => setBypassBootstrap(true)}>
          <Suspense fallback={LAZY_VIEW_FALLBACK}>
            <BootstrapWizard
              capabilities={capabilities}
              onComplete={async () => {
                setBypassBootstrap(false);
                if (ownerKey) setOwnerKey('');
                else await loadSession();
              }}
              onSwitchToSignIn={() => setBypassBootstrap(true)}
            />
          </Suspense>
        </LazyLoadBoundary>
      );
    }

    return (
      <LandingView
        googleSignInEnabled={Boolean(capabilities?.googleSignInEnabled)}
        magicLinkEnabled={Boolean(capabilities?.magicLinkEnabled)}
        needsBootstrap={Boolean(capabilities?.needsBootstrap)}
        inviteCode={inviteCode}
        invitePreview={invitePreview}
        magicEmail={magicEmail}
        magicBusy={magicBusy}
        magicNotice={magicNotice}
        ownerKey={ownerKey}
        showKeyLogin={showKeyLogin}
        onMagicEmailChange={(v) => { setMagicEmail(v); if (magicNotice) setMagicNotice(null); }}
        onMagicSubmit={(e) => void handleMagicLinkRequest(e)}
        onOwnerKeyChange={setOwnerKey}
        onToggleKeyLogin={() => setShowKeyLogin((v) => !v)}
        onOpenBootstrap={() => setBypassBootstrap(false)}
      />
    );
  }

  return (
    <div className="studio-shell">
      {!sidebarCollapsed && <div className="mobile-backdrop" onClick={() => setSidebarCollapsed(true)} />}

      <Sidebar
        key={workspace}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
        workspace={workspace}
        allowedWorkspaces={user.allowedWorkspaces}
        onChangeWorkspace={(ws) => {
          switchWorkspace(ws);
          setActiveProjectId(null);
          setSelectedId(null);
          setSelectedDraftIdx(null);
          setSteerText('');
          setSteerPiiState(null);
          setShareModal(null);
          setExportOpen(false);
          if (activeView === 'council') setActiveView('composer');
        }}
        projects={projects}
        activeProjectId={activeProjectId}
        onSelectProject={setActiveProjectId}
        onCreateProject={handleCreateProject}
        onDeleteProject={handleDeleteProject}
        councils={councils}
        selectedCouncilId={selectedId}
        activeView={activeView}
        onSelectCouncil={(id) => {
          setSelectedId(id);
          setSelectedDraftIdx(null);
          setSteerPiiState(null);
          setActiveView('council');
          setSubTab('canvas');
          if (window.innerWidth <= 820) setSidebarCollapsed(true);
        }}
        onToggleArchive={handleToggleArchive}
        archivingIds={archivingIds}
        onNewCouncil={() => {
          setActiveView('composer');
          if (window.innerWidth <= 820) setSidebarCollapsed(true);
        }}
        onOpenAnalytics={() => {
          setActiveView('analytics');
          if (window.innerWidth <= 820) setSidebarCollapsed(true);
        }}
        onOpenSettings={() => {
          setActiveView('settings');
          if (window.innerWidth <= 820) setSidebarCollapsed(true);
        }}
        onOpenCmdK={() => setCmdkOpen(true)}
        runnerOnline={runnerOnline}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        userEmail={user.email}
        isAdmin={user.isAdmin}
        powerUserMode={powerUserMode}
        onOpenAccess={() => setAccessOpen(true)}
        onSignOut={() => void handleSignOut()}
      />

      <main className="studio-main">
        <StudioTopbar
          activeView={activeView}
          activeCouncil={activeCouncil}
          displayedDraft={displayedDraft}
          latestDraft={latestDraft}
          viewingLatestDraft={viewingLatestDraft}
          canFinalizeActiveCouncil={canFinalizeActiveCouncil}
          canAcceptActiveDraft={canAcceptActiveDraft}
          sidebarCollapsed={sidebarCollapsed}
          onOpenSidebar={() => setSidebarCollapsed(false)}
          powerUserMode={powerUserMode}
          exportOpen={exportOpen}
          onToggleExport={() => setExportOpen((v) => !v)}
          onCloseExport={() => setExportOpen(false)}
          ownerKey={ownerKey}
          onNotice={setNotice}
          gdocBusy={gdocBusy}
          archiving={Boolean(activeCouncil && archivingIds[activeCouncil.id])}
          inspectorOpen={inspectorOpen}
          onToggleInspector={() => setInspectorOpen((v) => !v)}
          onDownloadExport={handleDownloadExport}
          onCopyBrief={handleCopyBrief}
          onOpenShare={() => { if (activeCouncil) setShareModal({ mode: 'share', councilId: activeCouncil.id }); }}
          onExportGoogleDoc={() => handleExportGoogleDoc()}
          onPrintBrief={() => { setSubTab('canvas'); window.setTimeout(() => window.print(), 60); }}
          onToggleArchive={handleToggleArchive}
          onTogglePause={async () => {
            if (!activeCouncil) return;
            await fetch(`/api/councils/${activeCouncil.id}/pause`, { method: 'POST', headers: authHeaders, credentials: 'include' });
            await loadData();
          }}
          onAccept={handleAccept}
        />

        <StudioNoticeBanner notice={notice} onDismiss={() => setNotice(null)} />

        <div className="studio-workspace-body">
          <div className="studio-canvas-col">
            <div className="studio-scroll">
              {activeView === 'composer' && (
                <NewCouncilComposer
                  key={workspace}
                  workspace={workspace}
                  ownerKey={ownerKey}
                  projects={projects}
                  defaultProjectId={activeProjectId === 'unassigned' ? null : activeProjectId}
                  capabilities={capabilities}
                  powerUserMode={powerUserMode}
                  initialDraft={pendingDraft}
                  onConsumeInitialDraft={() => {
                    setPendingDraft('');
                    try { sessionStorage.removeItem(PENDING_DRAFT_STORAGE_KEY); } catch { /* ignore */ }
                  }}
                  quota={userQuota}
                  onCreate={async (payload) => {
                    await handleCreateCouncil(payload);
                    void refreshQuota();
                  }}
                />
              )}

              {activeView === 'analytics' && (
                <AnalyticsView
                  leaderboard={leaderboard}
                  roiSummary={roiSummary}
                  categoryFilter={categoryFilter}
                  onChangeCategory={setCategoryFilter}
                  windowFilter={windowFilter}
                  onChangeWindow={setWindowFilter}
                  scopeFilter={scopeFilter}
                  onChangeScope={setScopeFilter}
                  globalOptIn={globalOptIn}
                  optedInWorkspaceCount={optedInWorkspaceCount}
                  isAdmin={user.isAdmin}
                  onToggleGlobalOptIn={async (next) => {
                    const targetWs = workspace;
                    const res = await fetch('/api/settings/analytics', {
                      method: 'PUT',
                      headers: authHeaders,
                      credentials: 'include',
                      body: JSON.stringify({ workspaceId: targetWs, shareGlobalLeaderboard: next }),
                    });
                    if (workspaceRef.current !== targetWs) return;
                    if (res.ok) {
                      setGlobalOptIn(next);
                      setNotice(next ? 'Enabled anonymized global leaderboard sharing for this workspace.' : 'Disabled global leaderboard sharing for this workspace.');
                      void loadData();
                    } else {
                      setNotice(`Failed to update global leaderboard sharing (${res.status}).`);
                    }
                  }}
                />
              )}

              {activeView === 'settings' && (
                <LazyLoadBoundary onDismiss={() => setActiveView('composer')}>
                  <Suspense fallback={LAZY_VIEW_FALLBACK}>
                    <SettingsView
                      workspace={workspace}
                      authHeaders={authHeaders}
                      isAdmin={user.isAdmin}
                      magicLinkEnabled={capabilities?.magicLinkEnabled}
                      powerUserMode={powerUserMode}
                      onTogglePowerUserMode={handleTogglePowerUserMode}
                      onOpenAccess={() => setAccessOpen(true)}
                      onModelsUpdated={() => void loadSession()}
                    />
                  </Suspense>
                </LazyLoadBoundary>
              )}

              {activeView === 'council' && activeCouncil && (
                <DecisionCanvas
                  council={activeCouncil}
                  ownerKey={ownerKey}
                  currentUserId={isCookieAuth(user.authMethod) ? user.email : 'owner'}
                  isAdmin={user.isAdmin}
                  diagnostics={activeDiagnostics}
                  councilDelta={activeCouncilDelta}
                  canSwitchToHubChair={Boolean((capabilities?.hostedProviders && (capabilities.hostedProviders.anthropic || capabilities.hostedProviders.openai || capabilities.hostedProviders.google)) || capabilities?.xaiAutoEnabled)}
                  runnerOnline={runnerOnline}
                  runnerStatus={capabilities?.runnerStatus ?? null}
                  subTab={subTab}
                  selectedDraftIdx={selectedDraftIdx}
                  onSelectDraftIdx={setSelectedDraftIdx}
                  onChangeSubTab={setSubTab}
                  onUnseal={handleUnseal}
                  onBlindVote={handleBlindVote}
                  onVerifyCrux={handleVerifyCrux}
                  onRecordRetro={handleRecordRetro}
                  onRecordDecisionImpact={canFinalizeActiveCouncil ? handleRecordDecisionImpact : undefined}
                  onFollowUp={handleFollowUp}
                  onRecoverChair={handleRecoverChair}
                />
              )}
            </div>

            {activeView === 'council' && activeCouncil && activeCouncil.status !== 'accepted' && activeCouncil.status !== 'killed' && (
              <StudioSteerDock
                councilId={activeCouncil.id}
                steerText={steerText}
                steerPiiState={steerPiiState}
                onSteerTextChange={setSteerText}
                onDismissPii={() => setSteerPiiState(null)}
                onSubmitSteer={submitSteer}
                onHandleSteer={handleSteer}
              />
            )}
          </div>

          {activeView === 'council' && activeCouncil && inspectorOpen && (
            <InspectorDrawer
              council={activeCouncil}
              projects={projects}
              onMoveProject={handleMoveProject}
              onRunRubricJudge={handleRunRubricJudge}
              runningRubricJudge={Boolean(runningRubricIds[activeCouncil.id])}
              onClose={() => setInspectorOpen(false)}
            />
          )}
        </div>
      </main>

      <StudioOverlays
        activeView={activeView}
        activeCouncil={activeCouncil}
        councils={councils}
        projects={projects}
        theme={theme}
        sidebarCollapsed={sidebarCollapsed}
        canAcceptActiveDraft={canAcceptActiveDraft}
        mobileExportSheetOpen={mobileExportSheetOpen}
        gdocBusy={gdocBusy}
        cmdkOpen={cmdkOpen}
        accessOpen={accessOpen}
        user={user}
        authHeaders={authHeaders}
        shareModal={shareModal}
        onSetSidebarCollapsed={setSidebarCollapsed}
        onSetActiveView={setActiveView}
        onSelectCouncil={(id) => { setSelectedId(id); setSelectedDraftIdx(null); setActiveView('council'); setSubTab('canvas'); }}
        onClearSelectedCouncil={() => setSelectedId(null)}
        onSelectProject={setActiveProjectId}
        onToggleInspector={() => setInspectorOpen((v) => !v)}
        onSetMobileExportSheetOpen={setMobileExportSheetOpen}
        onAccept={handleAccept}
        onDownloadExport={handleDownloadExport}
        onCopyBrief={handleCopyBrief}
        onShareModalChange={setShareModal}
        onExportGoogleDoc={handleExportGoogleDoc}
        onPrintBrief={() => { setSubTab('canvas'); window.setTimeout(() => window.print(), 60); }}
        onCloseCmdk={() => setCmdkOpen(false)}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onCloseAccess={() => setAccessOpen(false)}
      />
    </div>
  );
}
