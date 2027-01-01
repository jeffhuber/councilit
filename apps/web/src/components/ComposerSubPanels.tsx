import React from 'react';
import type { DecisionMemoryMatch } from '@councilit/shared';
import { AlertTriangle, Cpu } from 'lucide-react';

export interface SensitiveMatch {
  kind: string;
  label: string;
  preview: string;
  field: string;
}

export function ComposerMemoryPreview({ matches }: { matches: DecisionMemoryMatch[] }) {
  if (matches.length === 0) return null;
  return (
    <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
      <div style={{ fontWeight: 600, color: 'var(--muted)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
        Recalled Workspace Decisions (attached as read-only context)
      </div>
      {matches.map((m) => (
        <div key={m.councilId} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <strong>{m.title}</strong> · <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{m.councilId}</code>
          </span>
          {m.retroRating && (
            <span className={`pill ${m.retroRating === 'held_up' ? 'pill-ok' : 'pill-warn'}`} style={{ fontSize: 10.5, flexShrink: 0 }}>
              {m.retroRating === 'held_up' ? 'Held Up' : m.retroRating === 'mixed' ? 'Mixed' : 'Reversed'}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

export interface ComposerOllamaPanelProps {
  isRunnerOnline: boolean;
  discoveredOllamaModels: string[];
  selectedDiscoveredOllama: string[];
  customOllamaInput: string;
  customOllamaError: string | null;
  validOllamaModelsCount: number;
  distinctOllamaFamiliesCount: number;
  effectiveOfflineChairModel: string;
  onToggleModel: (model: string, checked: boolean) => void;
  onCustomInputChange: (value: string) => void;
}

export function ComposerOllamaPanel({
  isRunnerOnline,
  discoveredOllamaModels,
  selectedDiscoveredOllama,
  customOllamaInput,
  customOllamaError,
  validOllamaModelsCount,
  distinctOllamaFamiliesCount,
  effectiveOfflineChairModel,
  onToggleModel,
  onCustomInputChange,
}: ComposerOllamaPanelProps) {
  return (
    <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }}>
          <Cpu size={13} style={{ color: 'var(--accent)' }} />
          Local Ollama Panel
        </span>
        <span className={`pill ${isRunnerOnline ? 'pill-ok' : 'pill-warn'}`} style={{ fontSize: 11 }}>
          {isRunnerOnline ? `Runner online · ${discoveredOllamaModels.length} local model${discoveredOllamaModels.length === 1 ? '' : 's'}` : 'Runner offline · enter local tags'}
        </span>
      </div>
      {discoveredOllamaModels.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {discoveredOllamaModels.map((model) => {
            const checked = selectedDiscoveredOllama.includes(model);
            return (
              <label key={model} className={`pill ${checked ? 'pill-accent' : ''}`} style={{ cursor: 'pointer', fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>
                <input type="checkbox" checked={checked} style={{ margin: 0 }} onChange={(e) => onToggleModel(model, e.target.checked)} />
                {model}
              </label>
            );
          })}
        </div>
      )}
      <input
        className="input"
        type="text"
        aria-label="Custom local Ollama models"
        placeholder={discoveredOllamaModels.length > 0 ? 'Add extra local models (comma-separated, e.g. qwen2.5:14b, llama3.3:70b)' : 'Local Ollama models (comma-separated, e.g. qwen2.5:14b, llama3.3:70b)'}
        value={customOllamaInput}
        onChange={(e) => onCustomInputChange(e.target.value)}
        style={{ padding: '6px 10px', fontSize: 12.5, fontFamily: 'var(--font-mono)' }}
      />
      {customOllamaError && <div style={{ fontSize: 11.5, color: 'var(--danger)' }}>{customOllamaError}</div>}
      {!customOllamaError && validOllamaModelsCount > 0 && distinctOllamaFamiliesCount < 2 && (
        <div style={{ fontSize: 11.5, color: 'var(--warn)' }}>
          Select 2+ distinct model families (e.g. qwen2.5 + llama3.3) for a clean pass; 1 family runs in degraded mode.
        </div>
      )}
      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
        Chair: <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{effectiveOfflineChairModel || 'none'}</code> · Web search disabled in 100% offline local mode
      </div>
    </div>
  );
}

export interface ComposerPiiGuardBannerProps {
  matches: SensitiveMatch[];
  serverAckHash: string | null;
  busy: boolean;
  onRedactAndConvene: () => void;
  onContinueAnyway: () => void;
  onDismiss: () => void;
}

export function ComposerPiiGuardBanner({
  matches,
  serverAckHash,
  busy,
  onRedactAndConvene,
  onContinueAnyway,
  onDismiss,
}: ComposerPiiGuardBannerProps) {
  if (matches.length === 0) return null;
  const canRedact = !(serverAckHash && matches.every((m) => m.field.startsWith('Attachment')));
  return (
    <div role="alert" className="card-subtle" style={{ borderColor: 'var(--warn)', background: 'var(--warn-bg)', display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13, color: 'var(--warn)' }}>
        <AlertTriangle size={15} />
        Pre-Flight Secret &amp; PII Guard paused submission ({matches.length} item{matches.length === 1 ? '' : 's'} detected)
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {matches.map((m, idx) => (
          <span key={`${m.kind}-${m.field}-${idx}`} className="pill" style={{ background: 'var(--surface)', color: 'var(--ink)' }}>
            <strong>{m.label}</strong> ({m.field}): <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{m.preview}</code>
          </span>
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {canRedact && (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onRedactAndConvene}>
            Redact &amp; Convene
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onContinueAnyway}>
          {serverAckHash ? 'Convene Anyway' : 'Run Server Scan & Continue'}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
