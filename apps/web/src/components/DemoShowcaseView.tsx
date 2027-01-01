import React, { useEffect, useState } from 'react';
import type { Council, DecisionRoiSummary, LeaderboardRow, ProblemCategory } from '@councilit/shared';
import { BarChart3, ExternalLink, Moon, PanelRight, Sparkles, Sun } from 'lucide-react';
import { AnalyticsView, DecisionCanvas, type CouncilSubTab } from './DecisionCanvas';
import { InspectorDrawer, VendorBadge } from './InspectorDrawer';
import { getVendorTheme } from './vendorColors';

export interface DemoData {
  councils: Council[];
  leaderboard: LeaderboardRow[];
  roiSummary: DecisionRoiSummary;
}

export interface DemoShowcaseViewProps {
  initialData?: DemoData;
}

const noop = async () => undefined;

export function DemoShowcaseView({ initialData }: DemoShowcaseViewProps = {}) {
  const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
  const initialView = params.get('view') === 'analytics' ? 'analytics' : 'council';
  const initialTab = (['canvas', 'proposals', 'dispositions', 'ledger'].includes(params.get('tab') ?? '')
    ? params.get('tab')
    : 'canvas') as CouncilSubTab;

  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    params.get('theme') === 'dark' ? 'dark' : 'light',
  );
  const [data, setData] = useState<DemoData | null>(initialData ?? null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'council' | 'analytics'>(initialView);
  const [selectedId, setSelectedId] = useState<string>(
    params.get('council') || initialData?.councils[0]?.id || 'CI-DEMO-ARCH',
  );
  const [subTab, setSubTab] = useState<CouncilSubTab>(initialTab);
  const [selectedDraftIdx, setSelectedDraftIdx] = useState<number | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(
    params.get('inspector') === '0' ? false : params.get('inspector') === '1' || initialView === 'council',
  );
  const [categoryFilter, setCategoryFilter] = useState<ProblemCategory | ''>('');

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (initialData && !categoryFilter) {
      setData(initialData);
      return;
    }
    let active = true;
    const qs = categoryFilter ? `?category=${encodeURIComponent(categoryFilter)}` : '';
    void fetch(`/api/demo/councils${qs}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as DemoData;
        if (!active) return;
        setData(json);
        if (!json.councils.some((c) => c.id === selectedId) && json.councils[0]) {
          setSelectedId(json.councils[0].id);
        }
      })
      .catch(() => {
        if (active) setError('Unable to load interactive demo.');
      });
    return () => {
      active = false;
    };
  }, [categoryFilter]);

  if (error) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', color: 'var(--danger)', fontSize: 14 }}>
        {error}
      </div>
    );
  }
  if (!data) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', color: 'var(--muted)', fontSize: 13.5 }}>
        Loading Council It Interactive Demo...
      </div>
    );
  }

  const activeCouncil = data.councils.find((c) => c.id === selectedId) ?? data.councils[0];
  const activeCouncilSealed = Boolean(activeCouncil?.contributions.some((c) => !c.stale && c.sealed));

  return (
    <div style={{ minHeight: '100dvh', display: 'flex', flexDirection: 'column', background: 'var(--bg)' }}>
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '10px 18px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--surface)',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <a href="/" className="brand-mark" style={{ fontSize: 18, textDecoration: 'none', color: 'inherit' }}>
            <span className="brand-dot" />
            Council It
          </a>
          <span className="pill pill-accent" style={{ fontSize: 11 }}>
            <Sparkles size={11} /> Interactive Read-Only Demo
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {data.councils.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`btn btn-sm ${view === 'council' && activeCouncil?.id === c.id ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => {
                setView('council');
                setSelectedId(c.id);
                setSelectedDraftIdx(null);
                setSubTab('canvas');
              }}
            >
              {c.category === 'ui_design' ? 'Design Council' : c.category === 'hardware' ? 'Trade-Off Gate' : 'Thorough + Rubric'}
            </button>
          ))}
          <button
            type="button"
            className={`btn btn-sm ${view === 'analytics' ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => setView('analytics')}
          >
            <BarChart3 size={13} /> Analytics &amp; Rubric
          </button>
          {view === 'council' && (
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => setInspectorOpen((v) => !v)}
              title="Toggle Inspector"
            >
              <PanelRight size={15} />
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            title="Toggle theme"
          >
            {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
          </button>
          <a href="/" className="btn btn-sm" style={{ textDecoration: 'none' }}>
            Sign In <ExternalLink size={12} />
          </a>
        </div>
      </header>

      {view === 'council' && activeCouncil && activeCouncil.seats.length > 0 && !activeCouncilSealed && (
        <div
          aria-label="Demo council panel vendors"
          style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '8px 18px', borderBottom: '1px solid var(--border)', background: 'var(--surface-subtle)' }}
        >
          <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase', color: 'var(--muted)', marginRight: 4 }}>
            Panel
          </span>
          {activeCouncil.seats.map((seat) => {
            const vendorTheme = getVendorTheme(seat.vendor);
            const label = seat.seatId === activeCouncil.chairSeatId ? `${seat.displayName} · Chair` : seat.displayName;
            return (
              <VendorBadge key={seat.seatId} vendor={seat.vendor} label={label} title={`${seat.displayName} · ${vendorTheme.label} (${seat.modelId})`} />
            );
          })}
        </div>
      )}

      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <main style={{ flex: 1, overflowY: 'auto', padding: '24px 28px 48px' }}>
          {view === 'analytics' ? (
            <AnalyticsView
              leaderboard={data.leaderboard}
              roiSummary={data.roiSummary}
              categoryFilter={categoryFilter}
              onChangeCategory={setCategoryFilter}
            />
          ) : (
            activeCouncil && (
              <DecisionCanvas
                council={activeCouncil}
                ownerKey=""
                currentUserId="demo-owner"
                subTab={subTab}
                selectedDraftIdx={selectedDraftIdx}
                onSelectDraftIdx={setSelectedDraftIdx}
                onChangeSubTab={setSubTab}
                onUnseal={noop}
                onBlindVote={noop}
                onVerifyCrux={noop}
                onRecordRetro={noop}
              />
            )
          )}
        </main>
        {view === 'council' && inspectorOpen && activeCouncil && (
          <InspectorDrawer
            council={activeCouncil}
            projects={[]}
            onMoveProject={noop}
            onClose={() => setInspectorOpen(false)}
          />
        )}
      </div>
    </div>
  );
}
