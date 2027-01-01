import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, Lock, Pause, Play } from 'lucide-react';

export interface LandingSamplePlaybackProps {
  /** Optional 0-based stage index (0..3) for deterministic initial rendering. */
  initialStage?: number;
}

const VENDORS = [
  { name: 'Claude', colorVar: 'var(--vendor-anthropic)', stance: 'Buy CPO Hybrid', rationale: 'Lower 4-yr depreciation, no mileage cap, flags home EV charger install cost.' },
  { name: 'OpenAI', colorVar: 'var(--vendor-openai)', stance: 'Lease EV', rationale: 'Lease credit trims monthly cost if driving stays under 12k mi/yr.' },
  { name: 'Gemini', colorVar: 'var(--vendor-google)', stance: 'Buy CPO Hybrid', rationale: 'Stronger resale liquidity and predictable 4–7 yr maintenance.' },
  { name: 'Grok', colorVar: 'var(--vendor-xai)', stance: 'Lease EV', rationale: 'Lower upfront cash outlay with full bumper-to-bumper warranty.' },
] as const;

export const SAMPLE_PLAYBACK_STAGES = [
  { id: 'blind', label: '1. Blind Round 1', time: '0:14', title: 'Blind Round 1' },
  { id: 'compare', label: '2. Unseal & Compare', time: '0:22', title: 'Unseal & Compare' },
  { id: 'critique', label: '3. Cross-Vendor Critique', time: '0:41', title: 'Cross-Vendor Critique' },
  { id: 'brief', label: '4. Verified Decision Brief', time: '0:54', title: 'Verified Decision Brief' },
] as const;

const AUTOPLAY_INTERVAL_MS = 4500;

function clampStage(stage: number | undefined): number {
  if (typeof stage !== 'number' || !Number.isFinite(stage)) return 0;
  return Math.max(0, Math.min(SAMPLE_PLAYBACK_STAGES.length - 1, Math.trunc(stage)));
}

export function LandingSamplePlayback({ initialStage }: LandingSamplePlaybackProps) {
  const [stage, setStage] = useState<number>(() => clampStage(initialStage));
  const [isPlaying, setIsPlaying] = useState<boolean>(false);

  useEffect(() => {
    if (initialStage !== undefined) { setStage(clampStage(initialStage)); return; }
    if (typeof window === 'undefined') return;
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced) setIsPlaying(true);
  }, [initialStage]);

  useEffect(() => {
    if (!isPlaying) return;
    const id = window.setInterval(() => setStage((prev) => (prev + 1) % SAMPLE_PLAYBACK_STAGES.length), AUTOPLAY_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [isPlaying]);

  const current = SAMPLE_PLAYBACK_STAGES[stage];
  const selectStage = (idx: number) => { setIsPlaying(false); setStage(clampStage(idx)); };
  const stepStage = (delta: number) => { setIsPlaying(false); setStage((prev) => (prev + delta + SAMPLE_PLAYBACK_STAGES.length) % SAMPLE_PLAYBACK_STAGES.length); };

  return (
    <section className="card" aria-label="Interactive sample council playback" style={{ maxWidth: 760, width: '100%', padding: '20px 22px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontFamily: 'var(--font-serif)', fontSize: 17, fontWeight: 600 }}>How a Council Works</span>
          <span className="pill" style={{ fontSize: 11 }}>Sample: Buy CPO Hybrid SUV vs. Lease EV</span>
          <span className="pill pill-accent" style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{current.time}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button type="button" className="btn btn-sm" aria-label="Previous stage" onClick={() => stepStage(-1)} style={{ padding: '4px 7px' }}><ChevronLeft size={13} /></button>
          <button type="button" className="btn btn-sm" aria-pressed={isPlaying} onClick={() => setIsPlaying((p) => !p)}>
            {isPlaying ? <Pause size={12} /> : <Play size={12} />}
            {isPlaying ? 'Pause' : 'Auto-play'}
          </button>
          <button type="button" className="btn btn-sm" aria-label="Next stage" onClick={() => stepStage(1)} style={{ padding: '4px 7px' }}><ChevronRight size={13} /></button>
        </div>
      </div>

      <div role="tablist" aria-label="Council walkthrough stages" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 14 }}>
        {SAMPLE_PLAYBACK_STAGES.map((s, idx) => {
          const active = idx === stage;
          return (
            <button
              key={s.id}
              id={`sample-tab-${s.id}`}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls="sample-playback-panel"
              className="btn btn-sm"
              onClick={() => selectStage(idx)}
              style={{
                fontSize: 11.5, padding: '5px 10px',
                borderColor: active ? 'var(--accent)' : 'var(--border)',
                background: active ? 'var(--accent-soft)' : 'var(--surface)',
                color: active ? 'var(--accent)' : 'var(--ink-secondary)',
                fontWeight: active ? 600 : 500,
              }}
            >
              {s.label}
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, opacity: 0.8 }}>{s.time}</span>
            </button>
          );
        })}
      </div>

      <div id="sample-playback-panel" role="tabpanel" aria-labelledby={`sample-tab-${current.id}`} className="card-subtle" style={{ padding: '14px 16px', minHeight: 162 }}>
        {(stage === 0 || stage === 1) && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
              <strong style={{ fontSize: 13 }}>
                {stage === 0 ? 'Independent models answer in sealed isolation' : 'All 4 unsealed simultaneously — 2-2 split exposed'}
              </strong>
              <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                {stage === 0 ? 'Locked until all answer — zero groupthink' : 'Agree on 4-yr TCO; diverge on incentives vs. setup'}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 8 }}>
              {VENDORS.map((v) => (
                <div key={v.name} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 9, padding: '10px 11px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 5 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
                      <span style={{ width: 8, height: 8, borderRadius: '50%', background: v.colorVar, flexShrink: 0 }} />
                      {v.name}
                    </span>
                    <span className="pill" style={{ fontSize: 10, padding: '1px 6px' }}>
                      {stage === 0 ? <><Lock size={10} />Sealed</> : v.stance}
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: 11.5, lineHeight: 1.45, color: stage === 0 ? 'var(--muted)' : 'var(--ink-secondary)' }}>
                    {stage === 0 ? 'Locked until all answer — zero groupthink' : v.rationale}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        {stage === 2 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
              <strong style={{ fontSize: 13 }}>Anonymized peer critique catches a hidden cost</strong>
              <span className="pill pill-ok" style={{ fontSize: 11 }}><CheckCircle2 size={11} />Accepted by Chair</span>
            </div>
            <div style={{ background: 'var(--surface)', border: '1px solid var(--warn)', borderRadius: 9, padding: '11px 13px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', marginBottom: 5 }}>
                <span className="pill pill-warn" style={{ fontSize: 10.5 }}><AlertTriangle size={11} />P1 Caught</span>
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Reviewer B (anonymized) · Challenges Round 1 EV Lease TCO</span>
              </div>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', marginBottom: 4 }}>
                P1 Caught · Missing 4-year insurance + Level-2 charger install ($3,100) swings total cost of ownership
              </div>
              <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                Both lease proposals assumed baseline insurance and omitted home 240V panel installation. Re-running the 4-year cashflow flips the net winner to CPO Hybrid.
              </p>
            </div>
          </div>
        )}

        {stage === 3 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <span className="pill pill-accent" style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>v2</span>
                <strong style={{ fontSize: 13.5 }}>Verified Decision Brief</strong>
              </div>
              <span className="pill pill-ok" style={{ fontSize: 11 }}><CheckCircle2 size={11} />+1 P1 blind spot caught · 4/4 vendors converged</span>
            </div>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--ink)' }}>
              <strong>Recommendation:</strong> Buy a 2–3 year CPO Hybrid SUV. After adding the $3,100 EV insurance and Level-2 charger delta, buying beats leasing by ~$2,480 over 4 years with zero mileage cap and higher residual value.
            </p>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, paddingTop: 4 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <span className="pill" style={{ fontSize: 11 }}>4-yr savings: ~$2,480</span>
                <span className="pill" style={{ fontSize: 11 }}>Zero mileage cap</span>
              </div>
              <a href="/demo" className="btn btn-sm btn-primary" style={{ textDecoration: 'none' }}>
                View full interactive /demo →
              </a>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
