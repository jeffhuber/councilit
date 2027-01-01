import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { HostedProviderSource, ModelCatalogEntry, ModelVendor, WorkspaceId } from '@councilit/shared';
import { Bell, Check, Copy, Cpu, FileText, KeyRound, Mail, Play, RefreshCw, ShieldCheck, Sliders, Trash2, Users } from 'lucide-react';
import { AdminInvitesCard } from './AdminInvitesCard';
import { PROVIDER_SOURCE_LABELS } from './BootstrapWizard';
import { hasVersionDrift, McpSetupCards, normalizeSemver, VersionDriftBanner } from './McpSetupCards';
import { formatWorkspaceLabel } from './Sidebar';

interface Props {
  workspace: WorkspaceId;
  authHeaders: Record<string, string>;
  isAdmin: boolean;
  magicLinkEnabled?: boolean;
  powerUserMode?: boolean;
  onTogglePowerUserMode?: (enabled: boolean) => void;
  onOpenAccess: () => void;
  onModelsUpdated: () => void;
}
interface SmokeRow { provider: ModelVendor; source?: HostedProviderSource | string; mode?: 'json' | 'grounding'; model: string; ok: boolean; latencyMs: number; detail: string; }
interface TokenRow { id: string; workspaceId: WorkspaceId; label: string; createdAt: string; lastSeenAt: string | null; }
interface PairCode { code: string; workspaceId: WorkspaceId; expiresAt: string; command: string; }
interface SettingsData {
  workspaceId: WorkspaceId; canManage: boolean;
  hostedProviders?: Record<ModelVendor, boolean>; providers?: Record<ModelVendor, boolean>;
  hostedProviderSources?: Record<ModelVendor, HostedProviderSource>;
  xaiConfigured?: boolean;
  xaiAutoEnabled?: boolean;
  xaiModel?: string;
  defaultModels: Record<ModelVendor, string>; effectiveModels?: Record<ModelVendor, string>;
  workspaceModels?: { anthropicModel?: string | null; openaiModel?: string | null; geminiModel?: string | null; anthropic?: string | null; openai?: string | null; google?: string | null } | null;
  modelCatalog: ModelCatalogEntry[];
  runner?: { online: boolean; version: string | null; hostname: string | null; connectedAt: string | null; capabilities: { claude: boolean; agy: boolean; codex: boolean; ollama: boolean; ollamaModels?: string[] } | null };
  pairedTokens?: TokenRow[];
  authStatus?: { masterSecretConfigured?: boolean; googleSignInEnabled?: boolean; magicLinkEnabled?: boolean; schemaVersion?: string | null };
  hubDiagnostics?: {
    hubVersion?: string | null;
    mcpCatalogVersion?: string | null;
    mcpEndpointUrl?: string | null;
    runnerVersionDrift?: boolean;
  };
  integrations?: {
    googleDocs?: { connected: boolean; accountEmail?: string | null; source?: 'oauth' | 'env' | 'none' };
    emailIntake?: { enabled: boolean; aliases: string[] };
  };
}

const formatProviderSource = (source?: string): string =>
  source && source in PROVIDER_SOURCE_LABELS ? PROVIDER_SOURCE_LABELS[source as HostedProviderSource] : source || '—';

const VENDORS: Array<{ id: ModelVendor; label: string }> = [{ id: 'anthropic', label: 'Anthropic' }, { id: 'openai', label: 'OpenAI' }, { id: 'google', label: 'Google' }];
const CAPS = ['claude', 'agy', 'codex', 'ollama'] as const;
const WRAP: React.CSSProperties = { maxWidth: 880, margin: '0 auto', padding: '24px 20px 64px', display: 'flex', flexDirection: 'column', gap: 18 };
const COL: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 12 };
const ROW: React.CSSProperties = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 };
const H2: React.CSSProperties = { fontFamily: 'var(--font-serif)', fontSize: 18, fontWeight: 600, margin: 0 };
const MONO: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: 12 };
const fmtTs = (iso?: string | null) => (!iso ? 'Never' : Number.isNaN(Date.parse(iso)) ? iso : new Date(iso).toLocaleString());
const urlB64ToBytes = (b64: string): Uint8Array<ArrayBuffer> => {
  const raw = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};
const bufToB64Url = (buf: ArrayBuffer | null): string => (buf ? btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : '');

export function SettingsView({ workspace, authHeaders, isAdmin, magicLinkEnabled, powerUserMode = true, onTogglePowerUserMode, onOpenAccess, onModelsUpdated }: Props) {
  const [data, setData] = useState<SettingsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [grounding, setGrounding] = useState(false);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [smokeResults, setSmokeResults] = useState<SmokeRow[] | null>(null);
  const [smokeErr, setSmokeErr] = useState<string | null>(null);
  const [models, setModels] = useState<Record<ModelVendor, string>>({ anthropic: '', openai: '', google: '' });
  const [modelsNote, setModelsNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [pairCode, setPairCode] = useState<PairCode | null>(null);
  const [pairErr, setPairErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedAlias, setCopiedAlias] = useState<string | null>(null);
  const [intErr, setIntErr] = useState<string | null>(null);
  const [pushCfg, setPushCfg] = useState<{ configured: boolean; vapidPublicKey: string | null } | null>(null);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushErr, setPushErr] = useState<string | null>(null);
  const pushSupported = typeof window !== 'undefined' && 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;

  const seqRef = useRef(0), wsRef = useRef(workspace), headersRef = useRef(authHeaders);
  wsRef.current = workspace; headersRef.current = authHeaders;
  const authToken = authHeaders.Authorization ?? '';

  const loadSettings = useCallback(async (signal?: AbortSignal) => {
    const seq = ++seqRef.current, reqWs = workspace;
    setLoading(true); setLoadErr(null);
    try {
      const res = await fetch(`/api/settings?workspace=${encodeURIComponent(reqWs)}`, { headers: headersRef.current, credentials: 'include', signal });
      if (seq !== seqRef.current || wsRef.current !== reqWs) return;
      if (!res.ok) { const err = (await res.json().catch(() => ({}))) as { error?: string }; setLoadErr(err.error ?? `Failed to load settings (HTTP ${res.status}).`); return; }
      const payload = (await res.json()) as SettingsData;
      if (seq !== seqRef.current || wsRef.current !== reqWs) return;
      setData(payload);
      const wm = payload.workspaceModels;
      setModels({ anthropic: wm?.anthropicModel ?? wm?.anthropic ?? '', openai: wm?.openaiModel ?? wm?.openai ?? '', google: wm?.geminiModel ?? wm?.google ?? '' });
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError' && seq === seqRef.current && wsRef.current === reqWs) setLoadErr('Unable to reach Council It Hub settings API.');
    } finally { if (seq === seqRef.current && wsRef.current === reqWs) setLoading(false); }
  }, [workspace, authToken]);

  useEffect(() => {
    setData(null); setSmokeResults(null); setSmokeErr(null); setModelsNote(null); setPairCode(null); setPairErr(null); setCopied(false); setCopiedAlias(null); setIntErr(null); setPushErr(null); setBusy({});
    const ac = new AbortController(); void loadSettings(ac.signal);
    void (async () => {
      let cfg: { configured: boolean; vapidPublicKey: string | null; subscribedEndpoints?: string[] } | null = null;
      try { const r = await fetch(`/api/push/config?workspaceId=${encodeURIComponent(workspace)}`, { headers: headersRef.current, credentials: 'include', signal: ac.signal }); if (r.ok && !ac.signal.aborted) { cfg = (await r.json()) as { configured: boolean; vapidPublicKey: string | null; subscribedEndpoints?: string[] }; setPushCfg(cfg); } } catch { /* ignore */ }
      if (pushSupported) { const reg = await navigator.serviceWorker.getRegistration().catch(() => undefined); const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null; if (!ac.signal.aborted) setPushEnabled(Boolean(sub && cfg?.subscribedEndpoints?.includes(sub.endpoint))); }
    })();
    return () => ac.abort();
  }, [loadSettings, pushSupported]);

  const togglePush = async () => {
    if (!pushSupported || !pushCfg?.configured || !pushCfg.vapidPublicKey) return;
    const reqWs = workspace; setPushErr(null); setBusy((p) => ({ ...p, push: true }));
    try {
      if (!await navigator.serviceWorker.getRegistration()) await navigator.serviceWorker.register('/sw.js');
      const reg = await navigator.serviceWorker.ready;
      if (pushEnabled) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) { await fetch('/api/push/subscriptions', { method: 'DELETE', headers: headersRef.current, credentials: 'include', body: JSON.stringify({ endpoint: sub.endpoint }) }); await sub.unsubscribe(); }
        if (wsRef.current === reqWs) setPushEnabled(false);
      } else {
        if (await Notification.requestPermission() !== 'granted') { if (wsRef.current === reqWs) setPushErr('Notification permission was denied.'); return; }
        const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToBytes(pushCfg.vapidPublicKey) });
        const keys = sub.toJSON().keys;
        const res = await fetch('/api/push/subscriptions', { method: 'POST', headers: headersRef.current, credentials: 'include', body: JSON.stringify({ workspaceId: reqWs, endpoint: sub.endpoint, keys: { p256dh: keys?.p256dh ?? bufToB64Url(sub.getKey('p256dh')), auth: keys?.auth ?? bufToB64Url(sub.getKey('auth')) } }) });
        if (wsRef.current !== reqWs) return;
        if (!res.ok) { const e = (await res.json().catch(() => ({}))) as { error?: string }; setPushErr(e.error ?? `Push registration failed (HTTP ${res.status}).`); return; }
        setPushEnabled(true);
      }
    } catch (err) { if (wsRef.current === reqWs) setPushErr(err instanceof Error ? err.message : 'Unable to update push notifications.'); }
    finally { if (wsRef.current === reqWs) setBusy((p) => ({ ...p, push: false })); }
  };

  const runAction = async <T,>(
    key: string, url: string, method: 'POST' | 'PUT' | 'DELETE', payload: unknown,
    onOk: (body: T) => Promise<void> | void, onErr: (msg: string) => void,
  ) => {
    const reqWs = workspace;
    setBusy((p) => ({ ...p, [key]: true }));
    try {
      const res = await fetch(url, {
        method, headers: headersRef.current, credentials: 'include',
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      });
      const body = (await res.json().catch(() => ({}))) as T & { error?: string };
      if (wsRef.current !== reqWs) return;
      if (!res.ok) { onErr(body.error ?? `Request failed (HTTP ${res.status}).`); return; }
      await onOk(body);
    } catch { if (wsRef.current === reqWs) onErr('Network error communicating with Council It Hub.'); }
    finally { if (wsRef.current === reqWs) setBusy((p) => ({ ...p, [key]: false })); }
  };

  if (loading && !data) return <div style={{ ...WRAP, color: 'var(--muted)', fontSize: 13.5 }}>Loading settings &amp; diagnostics...</div>;
  if (!data) return (
    <div style={WRAP}><div className="card" style={ROW}>
      <span style={{ color: 'var(--warn)', fontSize: 13.5 }}>{loadErr ?? 'Unable to load settings.'}</span>
      <button type="button" className="btn btn-sm" onClick={() => void loadSettings()}><RefreshCw size={13} /> Retry</button>
    </div></div>
  );

  const providers = data.hostedProviders ?? data.providers ?? { anthropic: false, openai: false, google: false };
  const providerSources = data.hostedProviderSources;
  const defaults = data.defaultModels ?? { anthropic: '', openai: '', google: '' };
  const effective: Record<ModelVendor, string> = {
    anthropic: data.effectiveModels?.anthropic || data.workspaceModels?.anthropicModel || data.workspaceModels?.anthropic || defaults.anthropic,
    openai: data.effectiveModels?.openai || data.workspaceModels?.openaiModel || data.workspaceModels?.openai || defaults.openai,
    google: data.effectiveModels?.google || data.workspaceModels?.geminiModel || data.workspaceModels?.google || defaults.google,
  };
  const runner = data.runner ?? { online: false, version: null, hostname: null, connectedAt: null, capabilities: null };
  const catalog = data.modelCatalog ?? [], pairedTokens = data.pairedTokens ?? [], ollamaModels = runner.capabilities?.ollamaModels ?? [];
  const normalizedRunnerVer = normalizeSemver(runner.version);
  const runnerVer = normalizedRunnerVer ? `v${normalizedRunnerVer}` : '—';
  const hubDiag = data.hubDiagnostics;
  const hubVersion = normalizeSemver(hubDiag?.hubVersion);
  const mcpCatalogVersion = hubDiag?.mcpCatalogVersion?.trim() || null;
  const fallbackOrigin = typeof window !== 'undefined' && /^https?:\/\//i.test(window.location.origin)
    ? window.location.origin
    : 'https://mcp.councilit.ai';
  const mcpEndpointUrl = hubDiag?.mcpEndpointUrl?.trim() || `${fallbackOrigin}/mcp`;
  const runnerDrift = Boolean(runner.online && (hasVersionDrift(hubVersion, runner.version) || hubDiag?.runnerVersionDrift));
  const hasHostedProvider = Boolean(
    providers.anthropic || providers.openai || providers.google || data.xaiAutoEnabled
    || Object.values(providerSources ?? {}).some((s) => s && s !== 'none'),
  );
  const authActive = Boolean(
    data.authStatus?.masterSecretConfigured || data.authStatus?.googleSignInEnabled
    || (data.authStatus?.magicLinkEnabled ?? magicLinkEnabled) || authToken,
  );
  const gdoc = data.integrations?.googleDocs;
  const emailIntake = data.integrations?.emailIntake;
  const intakeAliases = emailIntake?.enabled
    ? Array.from(new Set(emailIntake.aliases?.length ? emailIntake.aliases : ['ask@councilit.com', `${workspace}@councilit.com`]))
    : [];

  const workspaceTitle = !powerUserMode && workspace.startsWith('u_') ? 'Private Workspace' : formatWorkspaceLabel(workspace);

  return (
    <div style={WRAP}>
      <div style={{ ...ROW, alignItems: 'flex-end' }}>
        <div>
          <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 26, fontWeight: 500, margin: '0 0 4px', color: 'var(--ink)' }}>{powerUserMode ? 'Settings & Diagnostics' : 'Settings'}</h1>
          <div style={{ fontSize: 13.5, color: 'var(--muted)' }}>Workspace: <strong style={{ color: 'var(--ink)' }}>{workspaceTitle}</strong></div>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" disabled={loading} onClick={() => void loadSettings()}><RefreshCw size={13} /> Refresh</button>
      </div>
      {loadErr && <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>{loadErr}</div>}

      {onTogglePowerUserMode && (
        <section className="card" style={COL}>
          <div style={ROW}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Sliders size={15} style={{ color: 'var(--muted)' }} />
                <h2 style={H2}>Power User Mode</h2>
                <span className={`pill ${powerUserMode ? 'pill-accent' : ''}`}>{powerUserMode ? 'On' : 'Off'}</span>
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                Reveal advanced controls: custom model panels, local runner pairing, model overrides, provider diagnostics, and workspace switcher.
              </div>
            </div>
            <button
              type="button"
              className={`btn btn-sm ${powerUserMode ? '' : 'btn-primary'}`}
              onClick={() => onTogglePowerUserMode(!powerUserMode)}
            >
              {powerUserMode ? 'Switch to Simple Mode' : 'Enable Power User Mode'}
            </button>
          </div>
        </section>
      )}

      {isAdmin && <AdminInvitesCard authHeaders={authHeaders} />}

      {powerUserMode && (<>
      <VersionDriftBanner
        hubVersion={hubVersion}
        runnerVersion={runner.version}
        runnerOnline={runner.online}
        runnerVersionDrift={hubDiag?.runnerVersionDrift}
      />
      <section className="card" style={COL}>
        <div style={ROW}>
          <h2 style={H2}>Hosted Cloud Providers &amp; Live Smoke Test</h2>
          {data.canManage && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
                <input type="checkbox" checked={grounding} disabled={busy.smoke} onChange={(e) => setGrounding(e.target.checked)} /> Include live web grounding
              </label>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy.smoke} onClick={() => {
                setSmokeErr(null);
                void runAction<{ results?: SmokeRow[] }>('smoke', '/api/settings/smoke-providers', 'POST', { workspaceId: workspace, grounding },
                  (b) => setSmokeResults(Array.isArray(b.results) ? b.results : []), setSmokeErr);
              }}><Play size={13} /> {busy.smoke ? 'Running...' : 'Run Smoke Test'}</button>
            </div>
          )}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
          {VENDORS.map(({ id, label }) => {
            const src = providerSources?.[id];
            const configured = src ? src !== 'none' : Boolean(providers[id]);
            const pillText = src ? formatProviderSource(src) : configured ? 'Configured' : 'Missing Key';
            return (
              <div key={id} className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={ROW}><strong style={{ fontSize: 13.5 }}>{label}</strong><span className={`pill ${configured ? 'pill-ok' : 'pill-warn'}`}>{pillText}</span></div>
                <div style={{ ...MONO, color: 'var(--muted)' }}>{effective[id]}</div>
              </div>
            );
          })}
          <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={ROW}>
              <strong style={{ fontSize: 13.5 }}>xAI (Grok)</strong>
              <span className={`pill ${data.xaiAutoEnabled ? 'pill-ok' : data.xaiConfigured ? 'pill-accent' : 'pill-warn'}`}>
                {data.xaiAutoEnabled ? 'Direct API' : data.xaiConfigured ? 'Gateway (opt-in)' : 'Optional Key'}
              </span>
            </div>
            <div style={{ ...MONO, color: 'var(--muted)' }}>{data.xaiModel || 'grok-4'}</div>
          </div>
        </div>
        {smokeErr && <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>{smokeErr}</div>}
        {smokeResults && (
          <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 10 }}>
            <table className="studio-table">
              <thead><tr><th>Provider</th><th>Transport</th><th>Model</th><th>Status</th><th>Latency</th><th>Detail</th></tr></thead>
              <tbody>
                {smokeResults.length === 0 ? <tr><td colSpan={6} style={{ color: 'var(--muted)' }}>No configured providers to test.</td></tr> : smokeResults.map((r, i) => (
                  <tr key={`${r.provider}-${r.mode ?? 'json'}-${i}`}>
                    <td style={{ textTransform: 'capitalize' }}>{r.provider}{r.mode === 'grounding' ? ' (web)' : ''}</td>
                    <td>{r.source ? <span className={`pill ${r.source === 'none' ? 'pill-warn' : ''}`}>{formatProviderSource(r.source)}</span> : '—'}</td>
                    <td style={MONO}>{r.model}</td>
                    <td><span className={`pill ${r.ok ? 'pill-ok' : 'pill-warn'}`}>{r.ok ? 'PASS' : 'FAIL'}</span></td>
                    <td style={MONO}>{r.latencyMs}ms</td>
                    <td style={{ fontSize: 12.5, color: 'var(--muted)' }}>{r.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" style={COL}>
        <h2 style={H2}>Per-Workspace Default Models ({workspace})</h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
          {VENDORS.map(({ id, label }) => {
            const opts = catalog.filter((m) => m.vendor === id), cur = models[id];
            return (
              <label key={id} className="field-label" style={{ marginBottom: 0 }}>
                {label}
                <select className="select" disabled={!data.canManage || busy.models} value={cur}
                  onChange={(e) => { setModels((p) => ({ ...p, [id]: e.target.value })); setModelsNote(null); }}>
                  <option value="">Use Hub Default ({defaults[id]})</option>
                  {Boolean(cur) && !opts.some((m) => m.id === cur) && <option value={cur}>{cur} (custom)</option>}
                  {opts.map((m) => <option key={m.id} value={m.id}>{m.id} (${m.inUsd}/${m.outUsd} / 1M)</option>)}
                </select>
              </label>
            );
          })}
        </div>
        <div style={ROW}>
          <span style={{ fontSize: 12.5, color: modelsNote ? (modelsNote.ok ? 'var(--ok)' : 'var(--warn)') : 'var(--muted)' }}>
            {modelsNote?.text ?? (!data.canManage ? 'Only workspace admins can modify default models.' : '')}
          </span>
          {data.canManage && (
            <button type="button" className="btn btn-primary btn-sm" disabled={busy.models} onClick={() => {
              const reqWs = workspace; setModelsNote(null);
              void runAction('models', '/api/settings/models', 'PUT', {
                workspaceId: reqWs, anthropicModel: models.anthropic || null, openaiModel: models.openai || null, geminiModel: models.google || null,
              }, async () => {
                setModelsNote({ text: 'Workspace default models saved.', ok: true });
                await loadSettings();
                if (wsRef.current === reqWs) onModelsUpdated();
              }, (m) => setModelsNote({ text: m, ok: false }));
            }}>{busy.models ? 'Saving...' : 'Save Workspace Models'}</button>
          )}
        </div>
      </section>

      <section className="card" style={COL}>
        <div style={ROW}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Cpu size={16} style={{ color: 'var(--muted)' }} /><h2 style={H2}>Local Runner &amp; 6-Digit Device Pairing</h2>
            <span className={`pill ${runner.online ? 'pill-ok' : 'pill-warn'}`}>{runner.online ? 'Online' : 'Offline'}</span>
            {runnerDrift && <span className="pill pill-warn">Version Drift</span>}
          </div>
          {data.canManage && (
            <button type="button" className="btn btn-primary btn-sm" disabled={busy.pair} onClick={() => {
              setPairErr(null); setCopied(false);
              void runAction<Partial<PairCode>>('pair', '/api/runner/pair-code', 'POST', { workspaceId: workspace }, (b) => {
                if (!b.code || !b.command || !b.expiresAt) { setPairErr('Unexpected pairing code response.'); return; }
                setPairCode({ code: b.code, workspaceId: workspace, expiresAt: b.expiresAt, command: b.command });
              }, setPairErr);
            }}><KeyRound size={13} /> {busy.pair ? 'Generating...' : 'Generate 6-Digit Pairing Code'}</button>
          )}
        </div>
        <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, fontSize: 12.5, color: 'var(--muted)' }}>
            <span>Version: <strong style={{ color: 'var(--ink)', ...MONO }}>{runnerVer}</strong></span>
            <span>Hostname: <strong style={{ color: 'var(--ink)' }}>{runner.hostname ?? '—'}</strong></span>
            <span>Connected: <strong style={{ color: 'var(--ink)' }}>{fmtTs(runner.connectedAt)}</strong></span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {CAPS.map((cap) => <span key={cap} className={`pill ${runner.capabilities?.[cap] ? 'pill-ok' : ''}`}>{cap}</span>)}
          </div>
          {ollamaModels.length > 0 && (
            <div style={{ fontSize: 12, color: 'var(--muted)', display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              <span>Ollama models:</span>{ollamaModels.map((m) => <span key={m} className="pill" style={{ ...MONO, fontSize: 11 }}>{m}</span>)}
            </div>
          )}
        </div>
        {pairErr && <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>{pairErr}</div>}
        {pairCode && (
          <div className="card-subtle" style={{ borderColor: 'var(--accent)', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={ROW}><span style={{ fontFamily: 'var(--font-mono)', fontSize: 28, fontWeight: 700, letterSpacing: '0.18em' }}>{pairCode.code}</span><span className="pill pill-accent">Expires {fmtTs(pairCode.expiresAt)}</span></div>
            <div style={ROW}>
              <code style={{ ...MONO, wordBreak: 'break-all' }}>{pairCode.command}</code>
              <button type="button" className="btn btn-sm" onClick={async () => {
                try { await navigator.clipboard.writeText(pairCode.command); setCopied(true); } catch { setPairErr('Clipboard unavailable; copy manually.'); }
              }}>{copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy'}</button>
            </div>
          </div>
        )}
        {data.canManage && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>Paired Runner Tokens ({pairedTokens.length})</div>
            {pairedTokens.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>No paired runner tokens for this workspace.</div> : pairedTokens.map((t) => (
              <div key={t.id} className="card-subtle" style={ROW}>
                <div><div style={{ fontWeight: 600, fontSize: 13 }}>{t.label}</div><div style={{ fontSize: 12, color: 'var(--muted)' }}>Created {fmtTs(t.createdAt)} · Last seen {fmtTs(t.lastSeenAt)}</div></div>
                <button type="button" className="btn btn-sm" disabled={busy[`rev:${t.id}`]} onClick={() => {
                  setPairErr(null);
                  void runAction(`rev:${t.id}`, `/api/runner/tokens/${encodeURIComponent(t.id)}?workspace=${encodeURIComponent(workspace)}`, 'DELETE', undefined, () => loadSettings(), setPairErr);
                }}><Trash2 size={12} /> {busy[`rev:${t.id}`] ? 'Revoking...' : 'Revoke'}</button>
              </div>
            ))}
          </div>
        )}
      </section>

      <McpSetupCards
        mcpEndpointUrl={mcpEndpointUrl}
        authActive={authActive}
        hasHostedProvider={hasHostedProvider}
        runnerOnline={runner.online}
        workspaceLabel={workspaceTitle}
      />
      </>)}

      <section className="card" style={COL}>
        <h2 style={H2}>{powerUserMode ? 'Ambient Intake & Integrations' : 'Connected Exports & Notifications'}</h2>
        <div className="card-subtle" style={ROW}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}><FileText size={14} style={{ color: 'var(--muted)' }} /><strong style={{ fontSize: 13.5 }}>Google Docs Export</strong><span className={`pill ${gdoc?.connected ? 'pill-ok' : ''}`}>{gdoc?.connected ? 'Connected' : 'Not Connected'}</span></div>
            <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>{gdoc?.connected ? `${gdoc.accountEmail ?? 'Connected account'}${gdoc.source === 'env' ? ' · server env' : ''}` : 'Save accepted decision memos directly to Google Docs without overwriting your manual edits.'}</div>
          </div>
          {data.canManage && (gdoc?.connected ? (gdoc.source !== 'env' ? (
            <button type="button" className="btn btn-sm" disabled={busy.gdocDisconnect} onClick={() => { setIntErr(null); void runAction('gdocDisconnect', `/api/settings/google-docs?workspace=${encodeURIComponent(workspace)}`, 'DELETE', undefined, () => loadSettings(), setIntErr); }}>{busy.gdocDisconnect ? 'Disconnecting...' : 'Disconnect'}</button>
          ) : null) : <a href={`/auth/google/docs/start?workspace=${encodeURIComponent(workspace)}`} className="btn btn-primary btn-sm">Connect Google Docs</a>)}
        </div>
        {powerUserMode && (
        <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}><Mail size={14} style={{ color: 'var(--muted)' }} /><strong style={{ fontSize: 13.5 }}>Email-to-Council Intake</strong><span className={`pill ${emailIntake?.enabled ? 'pill-ok' : ''}`}>{emailIntake?.enabled ? 'Enabled' : 'Unconfigured'}</span></div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {intakeAliases.length > 0 ? intakeAliases.map((alias) => (
              <span key={alias} className="pill" style={{ gap: 6, background: 'var(--surface)' }}><code style={MONO}>{alias}</code>
                <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '1px 4px' }} title={`Copy ${alias}`} onClick={async () => { try { await navigator.clipboard.writeText(alias); setCopiedAlias(alias); } catch { setIntErr('Clipboard unavailable.'); } }}>{copiedAlias === alias ? <Check size={12} /> : <Copy size={12} />}</button>
              </span>
            )) : (
              <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>Configure inbound email routing on the Hub to activate workspace intake aliases (e.g. <code style={MONO}>ask@councilit.com</code>, <code style={MONO}>{workspace}@councilit.com</code>).</span>
            )}
          </div>
        </div>
        )}
        {intErr && <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>{intErr}</div>}
        <div className="card-subtle" style={ROW}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Bell size={14} style={{ color: 'var(--muted)' }} /><strong style={{ fontSize: 13.5 }}>Push Notifications</strong>
              <span className={`pill ${pushEnabled && pushCfg?.configured ? 'pill-ok' : ''}`}>{!pushSupported ? 'Unsupported' : !pushCfg?.configured ? 'Unconfigured' : pushEnabled ? 'Enabled' : 'Off'}</span>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>{pushCfg?.configured ? `Notify this device when ${workspaceTitle} councils need attention.` : 'Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY on the Hub to enable Web Push.'}</div>
          </div>
          {pushSupported && pushCfg?.configured && <button type="button" className={`btn btn-sm ${pushEnabled ? '' : 'btn-primary'}`} disabled={busy.push} onClick={() => void togglePush()}>{busy.push ? 'Updating...' : pushEnabled ? 'Disable' : 'Enable'}</button>}
        </div>
        {pushErr && <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>{pushErr}</div>}
      </section>

      {(powerUserMode || isAdmin) && (
      <section className="card" style={COL}>
        <div style={ROW}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><ShieldCheck size={16} style={{ color: 'var(--muted)' }} /><h2 style={H2}>People &amp; Workspace Access + Hub Diagnostics</h2></div>
          {isAdmin && <button type="button" className="btn btn-sm" onClick={onOpenAccess}><Users size={13} /> Manage People &amp; Workspace Access</button>}
        </div>
        {powerUserMode && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <span className={`pill ${data.authStatus?.masterSecretConfigured ? 'pill-ok' : 'pill-warn'}`}>Auth Key Mode: {data.authStatus?.masterSecretConfigured ? 'COUNCIL_MASTER_SECRET (HKDF)' : 'Legacy env keys'}</span>
          <span className={`pill ${data.authStatus?.googleSignInEnabled ? 'pill-ok' : ''}`}>Google Sign-In: {data.authStatus?.googleSignInEnabled ? 'Enabled' : 'Disabled'}</span>
          <span className={`pill ${(data.authStatus?.magicLinkEnabled ?? magicLinkEnabled) ? 'pill-ok' : ''}`}>Email Magic Link: {(data.authStatus?.magicLinkEnabled ?? magicLinkEnabled) ? 'Enabled' : 'Disabled'}</span>
          <span className="pill" style={MONO}>Hub: {hubVersion ? `v${hubVersion}` : 'unknown'}</span>
          <span className="pill" style={MONO}>MCP Catalog: {mcpCatalogVersion ?? 'unknown'}</span>
          <span className="pill" style={MONO}>DB Schema: {data.authStatus?.schemaVersion ?? 'unknown'}</span>
        </div>
        )}
      </section>
      )}
    </div>
  );
}
