import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, Circle, Copy, Plug, Terminal } from 'lucide-react';

export interface McpClientCard {
  id: 'claude' | 'chatgpt' | 'gemini' | 'codex' | 't3-code' | 'devin';
  name: string;
  authMethod: 'OAuth 2.1' | 'CLI / Bearer';
  note: string;
  snippet: string;
}

export interface McpSetupCardsProps {
  mcpEndpointUrl: string;
  authActive: boolean;
  hasHostedProvider: boolean;
  runnerOnline: boolean;
  workspaceLabel: string;
}

export interface VersionDriftBannerProps {
  hubVersion: string | null | undefined;
  runnerVersion: string | null | undefined;
  runnerOnline: boolean;
  runnerVersionDrift?: boolean;
}

const COL: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 12 };
const ROW: React.CSSProperties = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 };
const H2: React.CSSProperties = { fontFamily: 'var(--font-serif)', fontSize: 18, fontWeight: 600, margin: 0 };
const MONO: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: 12 };
const CODE_BOX: React.CSSProperties = {
  ...MONO,
  background: 'var(--surface)',
  border: '1px solid var(--border)',
  borderRadius: 8,
  padding: '7px 10px',
  color: 'var(--ink)',
  wordBreak: 'break-all',
  lineHeight: 1.45,
};

export const RUNNER_UPGRADE_COMMAND = 'git pull && npm run build';
export const LOCAL_DOCTOR_COMMAND = 'councilit doctor';
const DEFAULT_MCP_ENDPOINT = 'https://mcp.councilit.ai/mcp';

export function normalizeSemver(version: string | null | undefined): string | null {
  if (typeof version !== 'string') return null;
  const cleaned = version.trim().replace(/^v/i, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function hasVersionDrift(hubVersion: string | null | undefined, runnerVersion: string | null | undefined): boolean {
  const hub = normalizeSemver(hubVersion);
  const runner = normalizeSemver(runnerVersion);
  return Boolean(hub && runner && hub !== runner);
}

const formatVersionLabel = (version: string | null | undefined): string => {
  const normalized = normalizeSemver(version);
  return normalized ? `v${normalized}` : 'unknown';
};

export function buildMcpClientConfigs(mcpEndpointUrl: string): McpClientCard[] {
  const endpoint = mcpEndpointUrl.trim().replace(/\/+$/, '') || DEFAULT_MCP_ENDPOINT;
  return [
    { id: 'claude', name: 'Claude', authMethod: 'OAuth 2.1', note: 'Settings → Connectors → Add custom connector (Web, Desktop, Mobile & Duet).', snippet: endpoint },
    { id: 'chatgpt', name: 'ChatGPT', authMethod: 'OAuth 2.1', note: 'Settings → Connectors (Developer Mode) → Create MCP App.', snippet: endpoint },
    { id: 'gemini', name: 'Gemini', authMethod: 'OAuth 2.1', note: 'Settings → Connected Apps → Add custom MCP (1-click OAuth).', snippet: endpoint },
    {
      id: 'codex',
      name: 'Codex',
      authMethod: 'CLI / Bearer',
      note: 'Export your seat or owner token to COUNCIL_OWNER_TOKEN, then register Council It MCP in Codex CLI.',
      snippet: `codex mcp add councilit --url ${endpoint} --bearer-token-env-var COUNCIL_OWNER_TOKEN`,
    },
    {
      id: 't3-code',
      name: 'T3 Code',
      authMethod: 'CLI / Bearer',
      note: 'Add a Streamable HTTP MCP server in T3 Code with your seat or owner Bearer header.',
      snippet: `URL: ${endpoint} | Header: Authorization: Bearer <YOUR_SEAT_OR_OWNER_TOKEN>`,
    },
    {
      id: 'devin',
      name: 'Devin',
      authMethod: 'OAuth 2.1',
      note: 'Settings → MCP Servers → Streamable HTTP (OAuth 2.1 DCR, or Bearer <YOUR_SEAT_OR_OWNER_TOKEN> for bots).',
      snippet: endpoint,
    },
  ];
}

function useCopyState() {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyErr, setCopyErr] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const copyText = async (id: string, text: string) => {
    setCopyErr(null);
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable');
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopiedId(null), 2000);
    } catch {
      setCopyErr('Clipboard unavailable; select and copy manually.');
    }
  };

  return { copiedId, copyErr, copyText };
}

export function VersionDriftBanner({ hubVersion, runnerVersion, runnerOnline, runnerVersionDrift }: VersionDriftBannerProps) {
  const { copiedId, copyErr, copyText } = useCopyState();
  const drifted = runnerOnline && (hasVersionDrift(hubVersion, runnerVersion) || Boolean(runnerVersionDrift));
  if (!drifted) return null;

  return (
    <section className="card" role="status" style={{ ...COL, borderColor: 'var(--warn)', background: 'var(--warn-bg)' }}>
      <div style={ROW}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <AlertTriangle size={16} style={{ color: 'var(--warn)' }} />
          <strong style={{ fontSize: 14, color: 'var(--ink)' }}>Local Runner Version Drift Detected</strong>
          <span className="pill pill-warn" style={MONO}>Hub {formatVersionLabel(hubVersion)} vs Runner {formatVersionLabel(runnerVersion)}</span>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => void copyText('upgrade', RUNNER_UPGRADE_COMMAND)}>
          {copiedId === 'upgrade' ? <Check size={13} /> : <Copy size={13} />}
          {copiedId === 'upgrade' ? 'Copied' : 'Copy Upgrade Command'}
        </button>
      </div>
      <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
        Rebuild your local runner checkout, restart the runner service (e.g. <code style={MONO}>./scripts/install-runner-launchd.sh</code> or <code style={MONO}>./scripts/start-runner.sh</code>), and verify with <code style={MONO}>councilit-runner doctor</code> once updated.
      </div>
      <code style={CODE_BOX}>{RUNNER_UPGRADE_COMMAND}</code>
      {copyErr && <div style={{ fontSize: 12, color: 'var(--warn)' }}>{copyErr}</div>}
    </section>
  );
}

export function McpSetupCards({ mcpEndpointUrl, authActive, hasHostedProvider, runnerOnline, workspaceLabel }: McpSetupCardsProps) {
  const { copiedId, copyErr, copyText } = useCopyState();
  const endpoint = mcpEndpointUrl.trim().replace(/\/+$/, '') || DEFAULT_MCP_ENDPOINT;
  const clients = buildMcpClientConfigs(endpoint);
  const computeReady = hasHostedProvider || runnerOnline;

  const computeDetail = hasHostedProvider && runnerOnline
    ? 'Hosted cloud providers configured and Local Runner online.'
    : hasHostedProvider
      ? 'Hosted cloud providers configured (Local Runner optional).'
      : runnerOnline
        ? 'Local Runner online for CLI and Ollama seats.'
        : 'Configure at least one hosted provider key or pair a Local Runner above.';

  const checklist = [
    {
      id: 'auth',
      done: authActive,
      badge: authActive ? 'Active' : 'Action needed',
      title: '1. Hub authentication active',
      detail: authActive
        ? 'Session and Hub authentication are active for this workspace.'
        : 'Configure COUNCIL_MASTER_SECRET, Google Sign-In, or Email Magic Link.',
    },
    {
      id: 'compute',
      done: computeReady,
      badge: computeReady ? 'Ready' : 'Action needed',
      title: '2. Hosted provider or paired Local Runner online',
      detail: computeDetail,
    },
    {
      id: 'frontdoor',
      done: false,
      badge: 'Next step',
      title: '3. Connect an MCP front door or open War Room',
      detail: `Attach any client above to ${endpoint}, or launch your first council in ${workspaceLabel}.`,
    },
    {
      id: 'doctor',
      done: false,
      badge: 'Optional',
      title: '4. Run local diagnostics via councilit doctor',
      detail: 'Verify local env, runner WebSocket, OAuth endpoints, loopback Ollama, and provider smoke.',
    },
  ];

  return (
    <>
      <section className="card" style={COL}>
        <div style={ROW}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Plug size={16} style={{ color: 'var(--muted)' }} />
            <h2 style={H2}>1-Click MCP Client Setup</h2>
          </div>
          <span className="pill" style={MONO}>{endpoint}</span>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
          Prefer OAuth 2.1 DCR for interactive clients. CLI and bot snippets use placeholders—never commit or share raw tokens.
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: 10 }}>
          {clients.map((client) => {
            const isCopied = copiedId === client.id;
            return (
              <div key={client.id} className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 8, justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={ROW}>
                    <strong style={{ fontSize: 13.5, color: 'var(--ink)' }}>{client.name}</strong>
                    <span className={`pill ${client.authMethod === 'OAuth 2.1' ? 'pill-accent' : ''}`}>{client.authMethod}</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.45 }}>{client.note}</div>
                  <code style={CODE_BOX}>{client.snippet}</code>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button type="button" className="btn btn-sm" onClick={() => void copyText(client.id, client.snippet)}>
                    {isCopied ? <Check size={12} /> : <Copy size={12} />} {isCopied ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        {copyErr && <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>{copyErr}</div>}
      </section>

      <section className="card" style={COL}>
        <div style={ROW}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Terminal size={16} style={{ color: 'var(--muted)' }} />
            <h2 style={H2}>First-Council Onboarding Checklist</h2>
          </div>
          <span className={`pill ${authActive && computeReady ? 'pill-ok' : 'pill-warn'}`}>
            {authActive && computeReady ? 'Ready for First Council' : 'Setup in Progress'}
          </span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {checklist.map((item) => (
            <div key={item.id} className="card-subtle" style={ROW}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, flex: 1, minWidth: 220 }}>
                {item.done
                  ? <CheckCircle2 size={16} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 2 }} />
                  : <Circle size={16} style={{ color: 'var(--muted)', flexShrink: 0, marginTop: 2 }} />}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <strong style={{ fontSize: 13, color: 'var(--ink)' }}>{item.title}</strong>
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>{item.detail}</span>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {item.id === 'doctor' && (
                  <button type="button" className="btn btn-sm" onClick={() => void copyText('doctor', LOCAL_DOCTOR_COMMAND)}>
                    {copiedId === 'doctor' ? <Check size={12} /> : <Copy size={12} />} {copiedId === 'doctor' ? 'Copied' : LOCAL_DOCTOR_COMMAND}
                  </button>
                )}
                <span className={`pill ${item.done ? 'pill-ok' : item.badge === 'Action needed' ? 'pill-warn' : ''}`}>{item.badge}</span>
              </div>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
