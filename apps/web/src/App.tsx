import React, { Suspense, useEffect, useRef, useState } from 'react';
import type { AnalyticsScope, AnalyticsWindow, Council, CouncilDeltaSummary, DecisionRoiSummary, HostedProviderSource, LeaderboardRow, ModelVendor, OutcomeRetroRating, ProblemCategory, Project, ProjectColor, SensitiveMatch, WorkspaceId } from '@councilit/shared';
import { redactSensitiveData } from '@councilit/shared/pii';
import { Archive, ArchiveRestore, Check, Copy, Download, ExternalLink, FileText, Link2, PanelLeftOpen, PanelRight, Pause, Play, Printer, Send } from 'lucide-react';
import { BottomSheet } from './components/BottomSheet';
import { AnalyticsView, DecisionCanvas, type CouncilDiagnostics, type CouncilSubTab } from './components/DecisionCanvas';
import { InspectorDrawer } from './components/InspectorDrawer';
import { INVITE_CODE_FORMAT_RE, LandingView, PENDING_DRAFT_STORAGE_KEY, PENDING_EVIDENCE_STORAGE_KEY, PENDING_INVITE_STORAGE_KEY, type InvitePreview } from './components/LandingView';
import { MobileBottomBar } from './components/MobileBottomBar';
import { NewCouncilComposer, type CapabilitiesInfo, type UserQuotaSummary } from './components/NewCouncilComposer';
import type { GoogleDocConflict } from './components/ShareExportModal';
import { Sidebar } from './components/Sidebar';

const AdminAccessModal = React.lazy(() => import('./components/AdminAccessModal').then((m) => ({ default: m.AdminAccessModal })));
const BootstrapWizard = React.lazy(() => import('./components/BootstrapWizard').then((m) => ({ default: m.BootstrapWizard })));
const CommandPalette = React.lazy(() => import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })));
const DemoShowcaseView = React.lazy(() => import('./components/DemoShowcaseView').then((m) => ({ default: m.DemoShowcaseView })));
const SettingsView = React.lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const ShareExportModal = React.lazy(() => import('./components/ShareExportModal').then((m) => ({ default: m.ShareExportModal })));
const SharedBriefView = React.lazy(() => import('./components/SharedBriefView').then((m) => ({ default: m.SharedBriefView })));

const LAZY_VIEW_FALLBACK = (
  <div className="card" style={{ margin: 24, color: 'var(--muted)', textAlign: 'center' }}>
    Loading...
  </div>
);
const SHEET_ACTION_STYLE: React.CSSProperties = { minHeight: 44, justifyContent: 'flex-start' };

function safeHttpsUrl(raw?: string | null): string | null {
  if (!raw) return null;
  try { const u = new URL(raw); return u.protocol === 'https:' ? u.toString() : null; } catch { return null; }
}

class LazyLoadBoundary extends React.Component<{ children: React.ReactNode; onDismiss?: () => void }, { failed: boolean }> {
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

type StudioCapabilities = CapabilitiesInfo & {
  magicLinkEnabled?: boolean;
  needsBootstrap?: boolean;
  hostedProviderSources?: Record<ModelVendor, HostedProviderSource>;
};

type ActiveView = 'composer' | 'council' | 'analytics' | 'settings';
const viewFromPath = (p: string): ActiveView => (p === '/settings' ? 'settings' : p === '/analytics' ? 'analytics' : 'composer');

interface SessionUser {
  email: string;
  name: string;
  picture: string | null;
  allowedWorkspaces: WorkspaceId[];
  finalizeWorkspaces?: WorkspaceId[];
  isAdmin: boolean;
  authMethod: 'google' | 'magic_link' | 'bootstrap' | 'owner_key' | 'dev_open';
}

const isCookieAuth = (m: SessionUser['authMethod']) => m === 'google' || m === 'magic_link' || m === 'bootstrap';

const STATUS_BADGE: Record<Council['status'], { label: string; cls: string }> = {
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
  const [ownerKey, setOwnerKey] = useState<string>(() => localStorage.getItem('councilit_owner_key') ?? '');
  const [showKeyLogin, setShowKeyLogin] = useState(false);
  const [bypassBootstrap, setBypassBootstrap] = useState(false);
  const [magicEmail, setMagicEmail] = useState('');
  const [magicBusy, setMagicBusy] = useState(false);
  const [magicNotice, setMagicNotice] = useState<{ text: string; ok: boolean } | null>(null);
  const [inviteCode, setInviteCode] = useState<string>(() => {
    const q = new URLSearchParams(window.location.search).get('invite')?.trim() ?? '';
    if (INVITE_CODE_FORMAT_RE.test(q)) {
      try { sessionStorage.setItem(PENDING_INVITE_STORAGE_KEY, q); } catch { /* ignore */ }
      const url = new URL(window.location.href);
      url.searchParams.delete('invite');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      return q;
    }
    try {
      const saved = sessionStorage.getItem(PENDING_INVITE_STORAGE_KEY) ?? '';
      return INVITE_CODE_FORMAT_RE.test(saved) ? saved : '';
    } catch { return ''; }
  });
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [userQuota, setUserQuota] = useState<UserQuotaSummary | null>(null);
  const [powerUserPref, setPowerUserPref] = useState<boolean | null>(() => {
    try {
      const saved = localStorage.getItem('councilit_power_user');
      return saved === 'true' ? true : saved === 'false' ? false : null;
    } catch { return null; }
  });
  const powerUserMode = powerUserPref ?? (Boolean(user?.isAdmin) || !userQuota);
  const handleTogglePowerUserMode = (enabled: boolean) => {
    setPowerUserPref(enabled);
    try { localStorage.setItem('councilit_power_user', String(enabled)); } catch { /* ignore */ }
  };
  const [pendingDraft, setPendingDraft] = useState<string>(() => {
    try { return sessionStorage.getItem(PENDING_DRAFT_STORAGE_KEY) ?? ''; } catch { return ''; }
  });
  const [authLoaded, setAuthLoaded] = useState(false);
  const [capabilities, setCapabilities] = useState<StudioCapabilities | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceId>('personal');
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [councils, setCouncils] = useState<Council[]>([]);
  const [runnerOnline, setRunnerOnline] = useState(false);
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
  const [gdocBusy, setGdocBusy] = useState(false);
  const [archivingIds, setArchivingIds] = useState<Record<string, boolean>>({});
  const archivingIdsRef = useRef<Set<string>>(new Set());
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
  const [steerPiiState, setSteerPiiState] = useState<{
    councilId: string;
    message: string;
    matches: Array<{ field: string; kind: SensitiveMatch['kind']; label: string; preview: string }>;
  } | null>(null);
  const [leaderboard, setLeaderboard] = useState<LeaderboardRow[]>([]);
  const [roiSummary, setRoiSummary] = useState<DecisionRoiSummary | null>(null);
  const [activeDiagnostics, setActiveDiagnostics] = useState<CouncilDiagnostics | null>(null);
  const [activeCouncilDelta, setActiveCouncilDelta] = useState<CouncilDeltaSummary | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<ProblemCategory | ''>('');
  const [windowFilter, setWindowFilter] = useState<AnalyticsWindow>('all');
  const [scopeFilter, setScopeFilter] = useState<AnalyticsScope>('workspace');
  const [globalOptIn, setGlobalOptIn] = useState(false);
  const [optedInWorkspaceCount, setOptedInWorkspaceCount] = useState<number | undefined>(undefined);
  const [notice, setNotice] = useState<string | null>(null);

  const authHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {}),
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

  const loadSession = async () => {
    try {
      const [meRes, capRes] = await Promise.all([
        fetch('/auth/me', { headers: authHeaders, credentials: 'include' }),
        fetch(`/api/capabilities?workspace=${encodeURIComponent(workspace)}`, { headers: authHeaders, credentials: 'include' }),
      ]);
      if (capRes.ok && capRes.headers.get('content-type')?.includes('application/json')) {
        const cap = (await capRes.json()) as StudioCapabilities;
        setCapabilities(cap);
        setRunnerOnline(cap.runnerOnline);
      }
      if (meRes.ok && meRes.headers.get('content-type')?.includes('application/json')) {
        const me = (await meRes.json()) as {
          authenticated: boolean;
          user: SessionUser | null;
          quota?: UserQuotaSummary | null;
        };
        setUser(me.user);
        setUserQuota(me.quota ?? null);
        if (me.user) {
          try {
            sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY);
            const savedDraft = sessionStorage.getItem(PENDING_DRAFT_STORAGE_KEY) ?? '';
            if (savedDraft) setPendingDraft(savedDraft);
          } catch { /* ignore */ }
          setInviteCode('');
        }
        if (me.user && !me.user.allowedWorkspaces.includes(workspace)) {
          setWorkspace(me.user.allowedWorkspaces[0]);
        }
        return;
      }
      setUser(null);
      setUserQuota(null);
    } catch {
      setUser(null);
      setUserQuota(null);
    } finally {
      setAuthLoaded(true);
    }
  };

  const refreshQuota = async () => {
    try {
      const res = await fetch('/auth/me', { headers: authHeadersRef.current, credentials: 'include' });
      if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) return;
      const me = (await res.json()) as { authenticated?: boolean; quota?: UserQuotaSummary | null };
      if (me.authenticated) setUserQuota(me.quota ?? null);
    } catch { /* keep existing session on transient failure */ }
  };

  const loadSeqRef = useRef(0);
  const loadData = async () => {
    if (!user) return;
    const seq = ++loadSeqRef.current;
    try {
      const [cRes, pRes, aRes, capRes] = await Promise.all([
        fetch(`/api/councils?workspace=${workspace}`, { headers: authHeaders, credentials: 'include' }),
        fetch(`/api/projects?workspace=${workspace}`, { headers: authHeaders, credentials: 'include' }),
        fetch(`/api/analytics?workspace=${workspace}&window=${windowFilter}&scope=${scopeFilter}${categoryFilter ? `&category=${categoryFilter}` : ''}`, {
          headers: authHeaders,
          credentials: 'include',
        }),
        fetch(`/api/capabilities?workspace=${encodeURIComponent(workspace)}`, { headers: authHeaders, credentials: 'include' }),
      ]);
      if (seq !== loadSeqRef.current) return;
      if (capRes.ok && capRes.headers.get('content-type')?.includes('application/json')) {
        const cap = (await capRes.json()) as StudioCapabilities;
        if (seq !== loadSeqRef.current) return;
        setCapabilities(cap);
      }
      if (pRes.ok) {
        const pData = (await pRes.json()) as { projects: Project[] };
        if (seq !== loadSeqRef.current) return;
        setProjects(pData.projects);
      }
      if (cRes.ok) {
        const data = (await cRes.json()) as { councils: Council[]; runnerOnline: boolean };
        if (seq !== loadSeqRef.current) return;
        setCouncils(data.councils);
        setRunnerOnline(data.runnerOnline);
        if (data.councils.length > 0 && !selectedId && activeView === 'council') {
          setSelectedId(data.councils[0].id);
        } else if (selectedId && !data.councils.some((c) => c.id === selectedId)) {
          setSelectedId(data.councils[0]?.id ?? null);
        }
      }
      if (aRes.ok) {
        const data = (await aRes.json()) as { leaderboard: LeaderboardRow[]; roiSummary?: DecisionRoiSummary; globalOptIn?: boolean; optedInWorkspaceCount?: number };
        if (seq !== loadSeqRef.current) return;
        setLeaderboard(data.leaderboard);
        setRoiSummary(data.roiSummary ?? null);
        if (typeof data.globalOptIn === 'boolean') setGlobalOptIn(data.globalOptIn);
        setOptedInWorkspaceCount(data.optedInWorkspaceCount);
      }
    } catch {
      if (seq === loadSeqRef.current) setNotice('Unable to reach Council It Hub API.');
    }
  };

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
    if (ownerKey) localStorage.setItem('councilit_owner_key', ownerKey);
    else localStorage.removeItem('councilit_owner_key');
    void loadSession();
  }, [ownerKey]);

  useEffect(() => {
    if (user) void loadData();
  }, [user, workspace, categoryFilter, windowFilter, scopeFilter]);

  const loadDataRef = useRef(loadData);
  loadDataRef.current = loadData;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const councilsRef = useRef(councils); councilsRef.current = councils;
  const authHeadersRef = useRef(authHeaders); authHeadersRef.current = authHeaders;

  useEffect(() => {
    const targetId = pendingDeepLinkRef.current;
    if (!user || !targetId) return;
    pendingDeepLinkRef.current = null;
    try { sessionStorage.removeItem('councilit_pending_council'); } catch { /* ignore */ }
    const cleanUrl = (v: ActiveView) => window.history.replaceState({ view: v }, '', v === 'settings' ? '/settings' : v === 'analytics' ? '/analytics' : '/');
    const selectLinked = (c: Council) => {
      if (c.workspaceId !== workspaceRef.current) {
        loadSeqRef.current += 1; setWorkspace(c.workspaceId); setActiveProjectId(null); setProjects([]); setLeaderboard([]); setRoiSummary(null); setSteerText(''); setSteerPiiState(null); setCouncils([c]);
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
    if (!user || !isCookieAuth(user.authMethod)) return;
    const es = new EventSource('/api/events/stream');
    es.addEventListener('council_update', () => void loadDataRef.current());
    return () => es.close();
  }, [user?.email, user?.authMethod]);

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

  const handleCreateCouncil = async (payload: Record<string, unknown>) => {
    const reqWorkspace = workspace;
    const rawAttachments = Array.isArray(payload.attachments)
      ? (payload.attachments as Array<{ filename: string; mimeType: string; contentBase64: string }>)
      : [];
    const totalB64Bytes = rawAttachments.reduce((s, a) => s + a.contentBase64.length, 0);
    const useStagedUpload = rawAttachments.length > 8 || totalB64Bytes > 9_000_000;
    const initialBody = useStagedUpload ? { ...payload, attachments: undefined, deferStart: true } : payload;
    const res = await fetch('/api/councils', {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify(initialBody),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
        acknowledgmentHash?: string;
        matches?: Array<{ field: string; kind: string; label: string; preview: string }>;
      };
      const thrown = new Error(err.message ?? err.error ?? 'Failed to convene council.') as Error & {
        code?: string;
        acknowledgmentHash?: string;
        matches?: Array<{ field: string; kind: string; label: string; preview: string }>;
      };
      if (err.error) thrown.code = err.error;
      if (typeof err.acknowledgmentHash === 'string') thrown.acknowledgmentHash = err.acknowledgmentHash;
      if (Array.isArray(err.matches)) thrown.matches = err.matches;
      throw thrown;
    }
    const data = (await res.json()) as { council: Council };
    if (useStagedUpload && rawAttachments.length > 0) {
      const batches: Array<typeof rawAttachments> = [];
      let cur: typeof rawAttachments = [];
      let curBytes = 0;
      for (const att of rawAttachments) {
        if (cur.length >= 8 || (cur.length > 0 && curBytes + att.contentBase64.length > 9_000_000)) {
          batches.push(cur);
          cur = [];
          curBytes = 0;
        }
        cur.push(att);
        curBytes += att.contentBase64.length;
      }
      if (cur.length > 0) batches.push(cur);
      for (const batch of batches) {
        const upRes = await fetch(`/api/councils/${encodeURIComponent(data.council.id)}/evidence`, {
          method: 'POST',
          headers: authHeaders,
          credentials: 'include',
          body: JSON.stringify({
            attachments: batch,
            ...(typeof payload.acknowledgmentHash === 'string' ? { acknowledgmentHash: payload.acknowledgmentHash } : {}),
          }),
        });
        const upBody = (await upRes.json().catch(() => null)) as {
          added?: unknown[];
          error?: string;
          message?: string;
          acknowledgmentHash?: string;
          matches?: Array<{ field: string; kind: string; label: string; preview: string }>;
        } | null;
        if (!upRes.ok || !upBody || !Array.isArray(upBody.added)) {
          const thrown = new Error(upBody?.message ?? upBody?.error ?? 'Failed to upload evidence batch.') as Error & {
            code?: string;
            acknowledgmentHash?: string;
            matches?: Array<{ field: string; kind: string; label: string; preview: string }>;
          };
          if (upBody?.error) thrown.code = upBody.error;
          if (typeof upBody?.acknowledgmentHash === 'string') thrown.acknowledgmentHash = upBody.acknowledgmentHash;
          if (Array.isArray(upBody?.matches)) thrown.matches = upBody.matches;
          throw thrown;
        }
      }
      const launchRes = await fetch(`/api/councils/${encodeURIComponent(data.council.id)}/launch`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
      });
      const launchBody = (await launchRes.json().catch(() => null)) as { council?: Council; error?: string } | null;
      if (!launchRes.ok || !launchBody?.council?.id) {
        throw new Error(launchBody?.error ?? 'Failed to launch council after uploading evidence.');
      }
    }
    if (workspaceRef.current !== reqWorkspace) return;
    setSelectedId(data.council.id);
    setSelectedDraftIdx(null);
    setActiveView('council');
    setSubTab('canvas');
    setNotice(`Council ${data.council.id} convened in Blind Round 1.`);
    await loadData();
  };

  const handleCreateProject = async (input: { name: string; color: ProjectColor; defaultConstraints: string[] }) => {
    const reqWorkspace = workspace;
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ workspaceId: reqWorkspace, ...input }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      const msg = err.error ?? 'Failed to create project.';
      if (workspaceRef.current === reqWorkspace) setNotice(msg);
      throw new Error(msg);
    }
    const { project } = (await res.json()) as { project: Project };
    if (workspaceRef.current !== reqWorkspace) return;
    setActiveProjectId(project.id);
    await loadData();
  };

  const handleDeleteProject = async (id: string) => {
    const reqWorkspace = workspace;
    const res = await fetch(`/api/projects/${id}`, { method: 'DELETE', headers: authHeaders, credentials: 'include' });
    if (res.ok && workspaceRef.current === reqWorkspace) {
      if (activeProjectId === id) setActiveProjectId(null);
      await loadData();
    }
  };

  const handleMoveProject = async (projectId: string | null) => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    const res = await fetch(`/api/councils/${activeCouncil.id}/project`, {
      method: 'PATCH',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ projectId }),
    });
    if (res.ok && workspaceRef.current === reqWorkspace) await loadData();
  };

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

  const handleToggleArchive = async (councilId: string, archived: boolean) => {
    if (archivingIdsRef.current.has(councilId)) return;
    const reqWorkspace = workspace;
    archivingIdsRef.current.add(councilId);
    setArchivingIds((prev) => ({ ...prev, [councilId]: true }));
    try {
      const res = await fetch(`/api/councils/${encodeURIComponent(councilId)}/archive`, {
        method: 'PATCH',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify({ archived }),
      });
      if (workspaceRef.current !== reqWorkspace) return;
      if (res.ok) {
        await loadData();
      } else {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice(err.error ?? `Could not ${archived ? 'archive' : 'unarchive'} council.`);
      }
    } catch {
      if (workspaceRef.current === reqWorkspace) {
        setNotice(`Could not ${archived ? 'archive' : 'unarchive'} council due to a network error.`);
      }
    } finally {
      archivingIdsRef.current.delete(councilId);
      setArchivingIds((prev) => {
        const next = { ...prev };
        delete next[councilId];
        return next;
      });
    }
  };

  const handleUnseal = async () => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    const res = await fetch(`/api/councils/${activeCouncil.id}/unseal`, { method: 'POST', headers: authHeaders, credentials: 'include' });
    if (workspaceRef.current !== reqWorkspace) return;
    if (res.ok) {
      const data = (await res.json().catch(() => ({}))) as { wakeResults?: Array<{ ok?: boolean; detail?: string }> };
      const failed = (Array.isArray(data.wakeResults) ? data.wakeResults : []).filter((w) => w.ok === false);
      setNotice(
        failed.length > 0
          ? `Round 1 unsealed, but chair wake reported: ${failed[0].detail ?? 'delivery failed'}.`
          : 'Round 1 unsealed; Chair synthesis woken.',
      );
      await loadData();
    } else {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setNotice(err.error ?? 'Could not unseal Round 1.');
    }
  };

  const submitSteer = async (message: string, acknowledgeSensitiveData = false) => {
    if (!activeCouncil || !message.trim()) return;
    const reqWorkspace = workspace;
    const reqCouncilId = activeCouncil.id;
    const trimmed = message.trim();
    const res = await fetch(`/api/councils/${reqCouncilId}/steer`, {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ message: trimmed, ...(acknowledgeSensitiveData ? { acknowledgeSensitiveData: true } : {}) }),
    });
    if (workspaceRef.current !== reqWorkspace) return;
    if (res.ok) {
      setSteerText('');
      setSteerPiiState(null);
      setNotice('Steering constraint locked; brief revision incremented.');
      await loadData();
    } else if (res.status === 422) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: string;
        matches?: Array<{ field: string; kind: SensitiveMatch['kind']; label: string; preview: string }>;
      };
      if (err.error === 'sensitive_data_detected' && Array.isArray(err.matches)) {
        setSteerPiiState({ councilId: reqCouncilId, message: trimmed, matches: err.matches });
      } else {
        setNotice(err.error ?? 'Steer rejected.');
      }
    } else {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setNotice(err.error ?? 'Steer failed.');
    }
  };

  const handleSteer = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitSteer(steerText);
  };

  const handleAccept = async () => {
    if (!activeCouncil || !displayedDraft || !viewingLatestDraft || !canAcceptActiveDraft) return;
    const reqWorkspace = workspace;
    const res = await fetch(`/api/councils/${activeCouncil.id}/accept`, {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ draftHash: displayedDraft.draftHash }),
    });
    if (workspaceRef.current !== reqWorkspace) return;
    if (res.ok) {
      setNotice(`Accepted Draft v${displayedDraft.version} (text-only approval recorded).`);
      await loadData();
    } else {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setNotice(err.error ?? 'Accept rejected.');
    }
  };

  const handleBlindVote = async (seatId: string) => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    const res = await fetch(`/api/councils/${activeCouncil.id}/blind-vote`, {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ winningSeatId: seatId }),
    });
    if (res.ok && workspaceRef.current === reqWorkspace) {
      setNotice('Blind vote recorded in Model Leaderboard.');
      await loadData();
    }
  };

  const handleRecordRetro = async (rating: OutcomeRetroRating, notes: string) => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    try {
      const res = await fetch(`/api/councils/${activeCouncil.id}/retro`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify({ rating, ...(notes.trim() ? { notes: notes.trim() } : {}) }),
      });
      if (workspaceRef.current !== reqWorkspace) return;
      if (res.ok) {
        setNotice('Outcome retrospective saved.');
        await loadData();
      } else {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice(err.error ?? 'Could not save outcome retro.');
      }
    } catch {
      if (workspaceRef.current === reqWorkspace) setNotice('Unable to reach Council It Hub API.');
    }
  };

  const handleVerifyCrux = async () => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    try {
      const res = await fetch(`/api/councils/${activeCouncil.id}/verify-crux`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify({}),
      });
      if (workspaceRef.current !== reqWorkspace) return;
      if (res.ok) {
        setNotice('Live web search enabled; Chair is verifying the decisive crux.');
        await loadData();
      } else {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice(err.error ?? 'Could not start live web verification.');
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

  const handleFollowUp = async (question: string): Promise<boolean> => {
    if (!activeCouncil) return false;
    const payload: Record<string, unknown> = {
      question,
      allowPaidCloudSeats: Boolean(activeCouncil.allowPaidCloudSeats),
      ...(activeCouncil.allowPaidCloudSeats ? { budgetCapUsd: activeCouncil.budgetCapUsd } : {}),
    };
    const sendFollowUp = (bodyObj: Record<string, unknown>) =>
      fetch(`/api/councils/${encodeURIComponent(activeCouncil.id)}/follow-up`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify(bodyObj),
      });
    try {
      let res = await sendFollowUp(payload);
      let body = (await res.json().catch(() => ({}))) as {
        council?: Council;
        inheritedAttachmentCount?: number;
        error?: string;
        message?: string;
        acknowledgmentHash?: string;
        matches?: Array<{ field: string; label: string; preview: string }>;
      };
      if (res.status === 422 && body.error === 'sensitive_data_detected' && body.acknowledgmentHash) {
        const preview = (body.matches ?? []).slice(0, 3).map((m) => `${m.label} in ${m.field}`).join(', ');
        if (window.confirm(`Sensitive data detected (${preview || 'check brief/evidence'}). Send follow-up anyway?`)) {
          res = await sendFollowUp({ ...payload, acknowledgmentHash: body.acknowledgmentHash });
          body = (await res.json().catch(() => ({}))) as typeof body;
        } else {
          setNotice('Follow-up cancelled so you can edit or redact sensitive content.');
          return false;
        }
      }
      if (!res.ok || !body.council) {
        setNotice(body.message || body.error || `Follow-up failed (${res.status}).`);
        return false;
      }
      const created = body.council;
      setCouncils((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
      setSelectedId(created.id);
      setActiveView('council');
      setSelectedDraftIdx(null);
      setSubTab('canvas');
      setNotice(`Started follow-up council ${created.id} (inherited ${body.inheritedAttachmentCount ?? 0} file(s)).`);
      return true;
    } catch {
      setNotice('Follow-up failed (network error). Please retry.');
      return false;
    }
  };

  const handleDownloadExport = async (format: 'md' | 'pdf', mode: 'executive' | 'dossier') => {
    if (!activeCouncil) return;
    setExportOpen(false);
    setMobileExportSheetOpen(false);
    const res = await fetch(`/api/councils/${activeCouncil.id}/export.${format}?mode=${mode}`, {
      headers: ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {},
      credentials: 'include',
    });
    if (!res.ok) {
      setNotice(`Export failed (${res.status}).`);
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeCouncil.id.toLowerCase()}-${mode}.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleCopyBrief = async () => {
    if (!activeCouncil) return;
    setExportOpen(false);
    setMobileExportSheetOpen(false);
    const res = await fetch(`/api/councils/${activeCouncil.id}/export.md?mode=executive`, {
      headers: ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {},
      credentials: 'include',
    });
    if (res.ok) {
      await navigator.clipboard.writeText(await res.text());
      setNotice('Executive Brief copied to clipboard.');
    }
  };

  const handleExportGoogleDoc = async (exportMode?: 'create_new', targetCouncilId?: string) => {
    const councilId = targetCouncilId ?? activeCouncil?.id;
    if (!councilId) return;
    setExportOpen(false); setMobileExportSheetOpen(false); setGdocBusy(true);
    const reqWorkspace = workspace, hadDoc = Boolean(activeCouncil?.id === councilId && activeCouncil.googleDoc);
    try {
      const res = await fetch(`/api/councils/${encodeURIComponent(councilId)}/export/google-doc`, {
        method: 'POST', headers: authHeaders, credentials: 'include', body: JSON.stringify(exportMode ? { mode: exportMode } : {}),
      });
      const b = (await res.json().catch(() => ({}))) as { url?: string; docUrl?: string; docId?: string; diffSummary?: string; error?: string; message?: string; googleDoc?: { url?: string } };
      if (workspaceRef.current !== reqWorkspace || selectedIdRef.current !== councilId) return;
      if (res.status === 409 && (!b.error || b.error === 'google_doc_revision_conflict')) {
        setShareModal({ mode: 'conflict', councilId, conflict: { message: b.message, docUrl: b.docUrl ?? b.url ?? activeCouncil?.googleDoc?.url, docId: b.docId, diffSummary: b.diffSummary } }); return;
      }
      if (!res.ok) {
        const msg = res.status === 503
          ? (b.message ?? 'Google Docs export is not connected yet. Connect it in Settings → Ambient Intake & Integrations.')
          : (b.message ?? b.error ?? `Google Docs export failed (HTTP ${res.status}).`);
        if (exportMode === 'create_new') throw new Error(msg);
        setNotice(msg); return;
      }
      setShareModal(null);
      const docUrl = safeHttpsUrl(b.url ?? b.docUrl ?? b.googleDoc?.url);
      if (docUrl) window.open(docUrl, '_blank', 'noopener,noreferrer');
      setNotice(exportMode === 'create_new' ? 'Exported as new Google Doc copy.' : hadDoc ? 'Linked Google Doc updated.' : 'Exported to Google Docs.');
      await loadData();
    } catch (err) {
      if (exportMode === 'create_new') throw err;
      if (workspaceRef.current === reqWorkspace && selectedIdRef.current === councilId) setNotice('Network error exporting to Google Docs.');
    } finally { setGdocBusy(false); }
  };

  const handleSignOut = async () => {
    await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
    try {
      sessionStorage.removeItem(PENDING_DRAFT_STORAGE_KEY);
      sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY);
      sessionStorage.removeItem(PENDING_EVIDENCE_STORAGE_KEY);
    } catch { /* ignore */ }
    setOwnerKey('');
    setUser(null);
    setUserQuota(null);
    setPendingDraft('');
    setCouncils([]);
    setProjects([]);
    setMagicNotice(null);
    setMobileExportSheetOpen(false);
    setBypassBootstrap(false);
  };

  const handleMagicLinkRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = magicEmail.trim();
    if (!trimmed) return;
    setMagicBusy(true);
    setMagicNotice(null);
    try {
      const res = await fetch('/auth/magic/request', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: trimmed, ...(inviteCode ? { inviteCode } : {}) }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
      if (res.ok) {
        setMagicEmail('');
        setMagicNotice({
          text: body.message ?? 'If this email has workspace access, a sign-in link has been sent.',
          ok: true,
        });
      } else {
        const msg =
          body.error === 'rate_limited'
            ? 'Too many sign-in requests. Please wait a few minutes and try again.'
            : body.error === 'invalid_email'
              ? 'Please enter a valid email address.'
              : body.error === 'magic_link_not_configured'
                ? 'Email sign-in is not configured on this Hub.'
                : body.error === 'csrf_origin_mismatch'
                  ? 'Request blocked by origin check. Reload this page and try again.'
                  : body.error ?? `Unable to send sign-in link (HTTP ${res.status}).`;
        setMagicNotice({ text: msg, ok: false });
      }
    } catch {
      setMagicNotice({ text: 'Unable to reach Council It Hub. Check your connection and try again.', ok: false });
    } finally {
      setMagicBusy(false);
    }
  };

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

  const statusMeta = activeCouncil ? STATUS_BADGE[activeCouncil.status] : null;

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
          loadSeqRef.current += 1;
          setWorkspace(ws);
          setActiveProjectId(null);
          setSelectedId(null);
          setSelectedDraftIdx(null);
          setSteerText('');
          setSteerPiiState(null);
          setCouncils([]);
          setProjects([]);
          setLeaderboard([]);
          setRoiSummary(null);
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
        <header className="studio-topbar no-print">
          <div className="topbar-title-group" style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            {sidebarCollapsed && (
              <button type="button" className="btn btn-ghost btn-icon" title="Open sidebar" onClick={() => setSidebarCollapsed(false)}>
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
                  onClick={() => setExportOpen((v) => !v)}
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
                          setExportOpen(false);
                          try {
                            const res = await fetch(`/api/councils/${activeCouncil.id}/export.html?draftVersion=${displayedDraft.version}`, {
                              headers: ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {},
                              credentials: 'include',
                            });
                            if (!res.ok) { setNotice(`HTML export failed (${res.status}).`); return; }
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
                            setNotice('HTML export failed due to a network error.');
                          }
                        }}
                      >
                        <span className="nav-item-main"><FileText size={14} /> Interactive Prototype (.html)</span>
                      </button>
                    )}
                    <button type="button" role="menuitem" className="nav-item" onClick={() => void handleDownloadExport('pdf', 'executive')}>
                      <span className="nav-item-main"><FileText size={14} /> Executive Brief (.pdf)</span>
                    </button>
                    <button type="button" role="menuitem" className="nav-item" onClick={() => void handleDownloadExport('md', 'executive')}>
                      <span className="nav-item-main"><FileText size={14} /> Executive Brief (.md)</span>
                    </button>
                    <button type="button" role="menuitem" className="nav-item" onClick={() => void handleDownloadExport('pdf', 'dossier')}>
                      <span className="nav-item-main"><Download size={14} /> Full Dossier (.pdf)</span>
                    </button>
                    <button type="button" role="menuitem" className="nav-item" onClick={() => void handleDownloadExport('md', 'dossier')}>
                      <span className="nav-item-main"><Download size={14} /> Full Dossier (.md)</span>
                    </button>
                    <button type="button" role="menuitem" className="nav-item" onClick={() => void handleCopyBrief()}>
                      <span className="nav-item-main"><Copy size={14} /> Copy Brief Markdown</span>
                    </button>
                    <button type="button" role="menuitem" className="nav-item" disabled={activeCouncil.dataClass === 'confidential'} title={activeCouncil.dataClass === 'confidential' ? 'Share links are disabled for Confidential councils' : undefined} onClick={() => { setExportOpen(false); setShareModal({ mode: 'share', councilId: activeCouncil.id }); }}>
                      <span className="nav-item-main"><Link2 size={14} /> Share Read-Only Link...</span>
                    </button>
                    <button type="button" role="menuitem" className="nav-item" disabled={gdocBusy} onClick={() => void handleExportGoogleDoc()}>
                      <span className="nav-item-main"><FileText size={14} /> {gdocBusy ? 'Exporting Google Doc...' : activeCouncil.googleDoc ? 'Update Google Doc' : 'Export to Google Docs'}</span>
                    </button>
                    {safeHttpsUrl(activeCouncil.googleDoc?.url) && (
                      <a href={safeHttpsUrl(activeCouncil.googleDoc?.url)!} target="_blank" rel="noopener noreferrer" role="menuitem" className="nav-item" style={{ textDecoration: 'none' }} onClick={() => setExportOpen(false)}><span className="nav-item-main"><ExternalLink size={14} /> Open Linked Google Doc</span></a>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className="nav-item"
                      onClick={() => {
                        setExportOpen(false);
                        setSubTab('canvas');
                        window.setTimeout(() => window.print(), 60);
                      }}
                    >
                      <span className="nav-item-main"><Printer size={14} /> Print Brief</span>
                    </button>
                  </div>
                )}
              </div>

              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(archivingIds[activeCouncil.id])}
                onClick={() => void handleToggleArchive(activeCouncil.id, !activeCouncil.archived)}
              >
                {activeCouncil.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
                {activeCouncil.archived ? 'Unarchive' : 'Archive'}
              </button>

              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  await fetch(`/api/councils/${activeCouncil.id}/pause`, { method: 'POST', headers: authHeaders, credentials: 'include' });
                  await loadData();
                }}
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
                onClick={() => void handleAccept()}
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
                onClick={() => setInspectorOpen((v) => !v)}
              >
                <PanelRight size={16} />
              </button>
            </div>
          )}
        </header>

        {notice && (
          <div
            className="no-print"
            style={{ padding: '7px 20px', background: 'var(--surface-subtle)', borderBottom: '1px solid var(--border)', fontSize: 12.5, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
          >
            <span>{notice}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNotice(null)}>Dismiss</button>
          </div>
        )}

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
                  subTab={subTab}
                  selectedDraftIdx={selectedDraftIdx}
                  onSelectDraftIdx={setSelectedDraftIdx}
                  onChangeSubTab={setSubTab}
                  onUnseal={handleUnseal}
                  onBlindVote={handleBlindVote}
                  onVerifyCrux={handleVerifyCrux}
                  onRecordRetro={handleRecordRetro}
                  onFollowUp={handleFollowUp}
                  onRecoverChair={handleRecoverChair}
                />
              )}
            </div>

            {activeView === 'council' && activeCouncil && activeCouncil.status !== 'accepted' && activeCouncil.status !== 'killed' && (
              <div className="steer-dock no-print">
                {steerPiiState && steerPiiState.councilId === activeCouncil.id && steerPiiState.message === steerText.trim() && (
                  <div role="alert" style={{ maxWidth: 820, margin: '0 auto 8px', padding: '8px 12px', borderRadius: 8, background: 'var(--warn-bg)', border: '1px solid var(--warn)', fontSize: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <span>
                      <strong>Secret/PII Guard:</strong> {steerPiiState.matches.map((m) => `${m.label} (${m.preview})`).join(', ')}
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => {
                          const clean = redactSensitiveData(steerPiiState.message).redacted;
                          setSteerText(clean);
                          setSteerPiiState(null);
                          void submitSteer(clean);
                        }}
                      >
                        Redact &amp; Steer
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void submitSteer(steerPiiState.message, true)}>
                        Send Anyway
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSteerPiiState(null)}>
                        Dismiss
                      </button>
                    </div>
                  </div>
                )}
                <form className="steer-form" onSubmit={(e) => void handleSteer(e)}>
                  <input
                    value={steerText}
                    onChange={(e) => { setSteerText(e.target.value); setSteerPiiState(null); }}
                    placeholder="Steer the council, add a constraint, or ask for a revision..."
                  />
                  <button type="submit" className="btn btn-primary btn-sm" disabled={!steerText.trim()}>
                    <Send size={13} />
                    Steer
                  </button>
                </form>
              </div>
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

      {sidebarCollapsed && (
        <MobileBottomBar
          activeView={activeView}
          hasActiveCouncil={Boolean(activeCouncil && activeView === 'council')}
          canAccept={canAcceptActiveDraft}
          hasInspector={Boolean(activeCouncil && activeView === 'council')}
          onOpenThreads={() => { setMobileExportSheetOpen(false); setSidebarCollapsed(false); }}
          onNewCouncil={() => {
            setActiveView('composer');
            setSelectedId(null);
            setMobileExportSheetOpen(false);
            if (window.innerWidth <= 820) setSidebarCollapsed(true);
          }}
          onOpenInspector={() => { setMobileExportSheetOpen(false); setInspectorOpen((v) => !v); }}
          onOpenExport={() => setMobileExportSheetOpen(true)}
          onAccept={() => { if (canAcceptActiveDraft) void handleAccept(); }}
        />
      )}

      <BottomSheet
        open={mobileExportSheetOpen && activeView === 'council' && Boolean(activeCouncil)}
        title="Export & Share"
        subtitle={activeCouncil?.title}
        onClose={() => setMobileExportSheetOpen(false)}
      >
        {activeCouncil && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {[
              { key: 'pdf-exec', icon: <FileText size={16} aria-hidden="true" />, label: 'Executive Brief (.pdf)', onClick: () => void handleDownloadExport('pdf', 'executive') },
              { key: 'md-exec', icon: <FileText size={16} aria-hidden="true" />, label: 'Executive Brief (.md)', onClick: () => void handleDownloadExport('md', 'executive') },
              { key: 'pdf-dos', icon: <Download size={16} aria-hidden="true" />, label: 'Full Dossier (.pdf)', onClick: () => void handleDownloadExport('pdf', 'dossier') },
              { key: 'md-dos', icon: <Download size={16} aria-hidden="true" />, label: 'Full Dossier (.md)', onClick: () => void handleDownloadExport('md', 'dossier') },
              { key: 'copy', icon: <Copy size={16} aria-hidden="true" />, label: 'Copy Brief Markdown', onClick: () => void handleCopyBrief() },
              {
                key: 'share',
                icon: <Link2 size={16} aria-hidden="true" />,
                label: 'Expiring Share Link & Decision Card',
                disabled: activeCouncil.dataClass === 'confidential',
                title: activeCouncil.dataClass === 'confidential' ? 'Share links are disabled for Confidential councils' : undefined,
                onClick: () => { setMobileExportSheetOpen(false); setShareModal({ mode: 'share', councilId: activeCouncil.id }); },
              },
              {
                key: 'gdoc',
                icon: <FileText size={16} aria-hidden="true" />,
                label: gdocBusy ? 'Exporting Google Doc...' : activeCouncil.googleDoc ? 'Update Google Doc' : 'Export to Google Docs',
                disabled: gdocBusy,
                onClick: () => void handleExportGoogleDoc(),
              },
              { key: 'print', icon: <Printer size={16} aria-hidden="true" />, label: 'Print Brief', onClick: () => { setMobileExportSheetOpen(false); setSubTab('canvas'); window.setTimeout(() => window.print(), 60); } },
            ].map((item) => (
              <button key={item.key} type="button" className="btn" style={SHEET_ACTION_STYLE} disabled={item.disabled} title={item.title} onClick={item.onClick}>
                {item.icon} {item.label}
              </button>
            ))}
            {safeHttpsUrl(activeCouncil.googleDoc?.url) && (
              <a
                href={safeHttpsUrl(activeCouncil.googleDoc?.url)!}
                target="_blank"
                rel="noopener noreferrer"
                className="btn"
                style={{ ...SHEET_ACTION_STYLE, textDecoration: 'none' }}
                onClick={() => setMobileExportSheetOpen(false)}
              >
                <ExternalLink size={16} aria-hidden="true" /> Open Linked Google Doc
              </a>
            )}
          </div>
        )}
      </BottomSheet>

      {cmdkOpen && (
        <LazyLoadBoundary onDismiss={() => setCmdkOpen(false)}>
          <Suspense fallback={null}>
            <CommandPalette
              open
              onClose={() => setCmdkOpen(false)}
              councils={councils}
              projects={projects}
              theme={theme}
              onSelectCouncil={(id) => { setSelectedId(id); setSelectedDraftIdx(null); setActiveView('council'); setSubTab('canvas'); }}
              onSelectProject={setActiveProjectId}
              onNewCouncil={() => setActiveView('composer')}
              onOpenAnalytics={() => setActiveView('analytics')}
              onOpenSettings={() => setActiveView('settings')}
              onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            />
          </Suspense>
        </LazyLoadBoundary>
      )}
      {accessOpen && user.isAdmin && (
        <LazyLoadBoundary onDismiss={() => setAccessOpen(false)}>
          <Suspense fallback={null}>
            <AdminAccessModal open onClose={() => setAccessOpen(false)} authHeaders={authHeaders} currentUserEmail={user.email} />
          </Suspense>
        </LazyLoadBoundary>
      )}
      {activeCouncil && shareModal && shareModal.councilId === activeCouncil.id && (
        <LazyLoadBoundary onDismiss={() => setShareModal(null)}>
          <Suspense fallback={null}>
            <ShareExportModal open mode={shareModal.mode} council={activeCouncil} authHeaders={authHeaders}
              conflict={shareModal.conflict} onCreateNewDocCopy={() => handleExportGoogleDoc('create_new', shareModal.councilId)} onClose={() => setShareModal(null)} />
          </Suspense>
        </LazyLoadBoundary>
      )}
    </div>
  );
}
