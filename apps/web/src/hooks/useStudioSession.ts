import { useEffect, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import type { AnalyticsScope, AnalyticsWindow, Council, DecisionRoiSummary, HostedProviderSource, LeaderboardRow, ModelVendor, ProblemCategory, Project, WorkspaceId } from '@councilit/shared';
import { INVITE_CODE_FORMAT_RE, PENDING_DRAFT_STORAGE_KEY, PENDING_INVITE_STORAGE_KEY } from '../components/LandingView';
import type { CapabilitiesInfo, UserQuotaSummary } from '../components/NewCouncilComposer';
import type { StudioActiveView } from '../components/StudioTopbar';

export type StudioCapabilities = CapabilitiesInfo & {
  magicLinkEnabled?: boolean;
  needsBootstrap?: boolean;
  hostedProviderSources?: Record<ModelVendor, HostedProviderSource>;
};

export interface SessionUser {
  email: string;
  name: string;
  picture: string | null;
  allowedWorkspaces: WorkspaceId[];
  finalizeWorkspaces?: WorkspaceId[];
  isAdmin: boolean;
  authMethod: 'google' | 'magic_link' | 'bootstrap' | 'owner_key' | 'dev_open';
}

export const isCookieAuth = (m: SessionUser['authMethod']) =>
  m === 'google' || m === 'magic_link' || m === 'bootstrap';

const MAGIC_LINK_ERROR_MESSAGES = new Map<string, string>([
  ['rate_limited', 'Too many sign-in requests. Please wait a few minutes and try again.'],
  ['invalid_email', 'Please enter a valid email address.'],
  ['magic_link_not_configured', 'Email sign-in is not configured on this Hub.'],
  ['csrf_origin_mismatch', 'Request blocked by origin check. Reload this page and try again.'],
]);

export interface UseStudioSessionParams {
  selectedId: string | null;
  activeView: StudioActiveView;
  setSelectedId: Dispatch<SetStateAction<string | null>>;
  setNotice: Dispatch<SetStateAction<string | null>>;
}

export function useStudioSession(params: UseStudioSessionParams) {
  const { selectedId, activeView, setSelectedId, setNotice } = params;
  const [ownerKey, setOwnerKey] = useState<string>(() => localStorage.getItem('councilit_owner_key') ?? '');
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
  const [user, setUser] = useState<SessionUser | null>(null);
  const [userQuota, setUserQuota] = useState<UserQuotaSummary | null>(null);
  const [pendingDraft, setPendingDraft] = useState<string>(() => {
    try { return sessionStorage.getItem(PENDING_DRAFT_STORAGE_KEY) ?? ''; } catch { return ''; }
  });
  const [authLoaded, setAuthLoaded] = useState(false);
  const [capabilities, setCapabilities] = useState<StudioCapabilities | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceId>('personal');
  const [projects, setProjects] = useState<Project[]>([]);
  const [councils, setCouncils] = useState<Council[]>([]);
  const [runnerOnline, setRunnerOnline] = useState(false);
  const [leaderboard, setLeaderboard] = useState<LeaderboardRow[]>([]);
  const [roiSummary, setRoiSummary] = useState<DecisionRoiSummary | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<ProblemCategory | ''>('');
  const [windowFilter, setWindowFilter] = useState<AnalyticsWindow>('all');
  const [scopeFilter, setScopeFilter] = useState<AnalyticsScope>('workspace');
  const [globalOptIn, setGlobalOptIn] = useState(false);
  const [optedInWorkspaceCount, setOptedInWorkspaceCount] = useState<number | undefined>(undefined);

  const authHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {}),
  };
  const authHeadersRef = useRef(authHeaders); authHeadersRef.current = authHeaders;
  const workspaceRef = useRef(workspace); workspaceRef.current = workspace;
  const councilsRef = useRef(councils); councilsRef.current = councils;
  const loadSeqRef = useRef(0);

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
        const me = (await meRes.json()) as { authenticated: boolean; user: SessionUser | null; quota?: UserQuotaSummary | null };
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
  const loadDataRef = useRef(loadData); loadDataRef.current = loadData;

  useEffect(() => {
    if (ownerKey) localStorage.setItem('councilit_owner_key', ownerKey);
    else localStorage.removeItem('councilit_owner_key');
    void loadSession();
  }, [ownerKey]);

  useEffect(() => {
    if (user) void loadData();
  }, [user, workspace, categoryFilter, windowFilter, scopeFilter]);

  useEffect(() => {
    if (!user || !isCookieAuth(user.authMethod)) return;
    const es = new EventSource('/api/events/stream');
    es.addEventListener('council_update', () => void loadDataRef.current());
    return () => es.close();
  }, [user?.email, user?.authMethod]);

  const switchWorkspace = (ws: WorkspaceId, initialCouncils: Council[] = []) => {
    loadSeqRef.current += 1;
    setWorkspace(ws);
    setCouncils(initialCouncils);
    setProjects([]);
    setLeaderboard([]);
    setRoiSummary(null);
  };

  const resetSession = () => {
    setOwnerKey('');
    setUser(null);
    setUserQuota(null);
    setPendingDraft('');
    setCouncils([]);
    setProjects([]);
    setMagicNotice(null);
  };

  const requestMagicLink = async (e: FormEvent) => {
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
        setMagicNotice({ text: body.message ?? 'If this email has workspace access, a sign-in link has been sent.', ok: true });
      } else {
        const msg = (body.error ? MAGIC_LINK_ERROR_MESSAGES.get(body.error) : undefined) ?? body.error ?? `Unable to send sign-in link (HTTP ${res.status}).`;
        setMagicNotice({ text: msg, ok: false });
      }
    } catch {
      setMagicNotice({ text: 'Unable to reach Council It Hub. Check your connection and try again.', ok: false });
    } finally {
      setMagicBusy(false);
    }
  };

  return {
    ownerKey, setOwnerKey, magicEmail, setMagicEmail, magicBusy, magicNotice, setMagicNotice,
    inviteCode, user, userQuota, pendingDraft, setPendingDraft, authLoaded, capabilities,
    workspace, workspaceRef, projects, councils, setCouncils, councilsRef, runnerOnline,
    leaderboard, roiSummary, categoryFilter, setCategoryFilter, windowFilter, setWindowFilter,
    scopeFilter, setScopeFilter, globalOptIn, setGlobalOptIn, optedInWorkspaceCount,
    authHeaders, authHeadersRef, loadSession, refreshQuota, loadData, loadDataRef,
    switchWorkspace, resetSession, requestMagicLink,
  };
}
