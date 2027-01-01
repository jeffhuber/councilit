import React, { useMemo, useState } from 'react';
import type { Council, Severity } from '@councilit/shared';
import { ArrowRight, CheckCircle2, FileDiff, ShieldAlert, XCircle } from 'lucide-react';
import { buildDraftDeltaSummary, filterChangedLinesWithContext, type DiffLineType } from './draftDiff';
import { getVendorTheme } from './vendorColors';

export interface DraftDiffViewProps {
  council: Council;
  fromVersion?: number;
  toVersion?: number;
}

const severityPill = (s: Severity) => (s === 'P0' ? 'pill pill-danger' : s === 'P1' ? 'pill pill-warn' : 'pill');
const BADGE_SM = { fontSize: 10.5, padding: '1px 7px' } as const;
const NUM_COL = { color: 'var(--muted)', textAlign: 'right', paddingRight: 8, userSelect: 'none' } as const;
const SELECT_STYLE = { width: 'auto', padding: '5px 10px', fontSize: 12.5 } as const;
const LINE_STYLE: Record<DiffLineType, { bg: string; color: string; border: string; prefix: string }> = {
  add: { bg: 'var(--ok-bg)', color: 'var(--ok)', border: '3px solid var(--ok)', prefix: '+' },
  remove: { bg: 'var(--danger-bg)', color: 'var(--danger)', border: '3px solid var(--danger)', prefix: '-' },
  context: { bg: 'var(--surface)', color: 'var(--muted)', border: '3px solid transparent', prefix: ' ' },
};

export function DraftDiffView({ council, fromVersion, toVersion }: DraftDiffViewProps) {
  const drafts = useMemo(() => [...council.drafts].sort((a, b) => a.version - b.version), [council.drafts]);
  const defaultFrom = fromVersion !== undefined && drafts.some((d) => d.version === fromVersion)
    ? fromVersion : drafts.length >= 2 ? drafts[drafts.length - 2].version : drafts[0]?.version ?? 1;
  const defaultTo = toVersion !== undefined && drafts.some((d) => d.version === toVersion)
    ? toVersion : drafts.length >= 1 ? drafts[drafts.length - 1].version : 1;

  const [choice, setChoice] = useState<{ key: string; from: number; to: number } | null>(null);
  const [changesOnly, setChangesOnly] = useState(true);
  const scopeKey = `${council.id}:${drafts.length}:${fromVersion ?? ''}:${toVersion ?? ''}`;
  const activeFrom = choice?.key === scopeKey ? choice.from : defaultFrom;
  const activeTo = choice?.key === scopeKey ? choice.to : defaultTo;

  const prevDraft = drafts.length >= 2 ? (drafts.find((d) => d.version === activeFrom) ?? drafts[drafts.length - 2]) : null;
  const nextDraft = drafts.length >= 2 ? (drafts.find((d) => d.version === activeTo) ?? drafts[drafts.length - 1]) : null;
  const summary = useMemo(() => (prevDraft && nextDraft ? buildDraftDeltaSummary(prevDraft, nextDraft, council.findings, drafts) : null), [prevDraft, nextDraft, council.findings, drafts]);
  const rows = useMemo(
    () => (!summary ? [] : changesOnly ? filterChangedLinesWithContext(summary.diff.lines, 2) : summary.diff.lines.map((line) => ({ kind: 'line' as const, line }))),
    [changesOnly, summary],
  );

  if (drafts.length === 0) return <div className="card" style={{ color: 'var(--muted)' }}>No synthesis drafts generated yet. Draft diffs appear once the Chair produces v1 and revises to v2.</div>;
  if (drafts.length === 1 || !prevDraft || !nextDraft || !summary) {
    const only = drafts[0];
    return (
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="pill pill-accent">Draft v{only.version}</span>
          <strong style={{ fontSize: 14 }}>Initial synthesis draft</strong>
          <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5, color: 'var(--muted)' }}>{only.draftHash}</code>
        </div>
        <div style={{ fontSize: 13, color: 'var(--muted)' }}>{only.versionNote || 'A revision diff will appear here once critique fixes produce Draft v2.'}</div>
      </div>
    );
  }

  let lastSection: string | undefined;
  const options = drafts.map((d) => <option key={d.version} value={d.version}>v{d.version}</option>);

  return (
    <section aria-label={`Draft diff v${prevDraft.version} to v${nextDraft.version}`} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontFamily: 'var(--font-serif)', fontSize: 19, fontWeight: 600 }}>
          <FileDiff size={17} /> Draft Revision Diff
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <select aria-label="Compare from draft" className="select" style={SELECT_STYLE} value={prevDraft.version} onChange={(e) => setChoice({ key: scopeKey, from: Number(e.target.value), to: nextDraft.version })}>{options}</select>
          <ArrowRight size={14} style={{ color: 'var(--muted)' }} />
          <select aria-label="Compare to draft" className="select" style={SELECT_STYLE} value={nextDraft.version} onChange={(e) => setChoice({ key: scopeKey, from: prevDraft.version, to: Number(e.target.value) })}>{options}</select>
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          <span className="pill pill-ok">+{summary.diff.addedCount} added</span>
          <span className="pill pill-danger">-{summary.diff.removedCount} removed</span>
          <span className={`pill ${summary.acceptedBlocking.length > 0 ? 'pill-accent' : ''}`}>
            {summary.acceptedBlocking.length} accepted P0/P1 {summary.acceptedBlocking.length === 1 ? 'fix' : 'fixes'}
          </span>
          {summary.artifactChanged && <span className="pill pill-accent">HTML prototype updated</span>}
          {summary.diff.truncated && <span className="pill pill-warn">Large draft summary diff</span>}
        </div>
        <div role="group" aria-label="Diff view mode" style={{ display: 'flex', gap: 4 }}>
          <button type="button" className={`btn btn-sm ${changesOnly ? 'btn-primary' : ''}`} aria-pressed={changesOnly} onClick={() => setChangesOnly(true)}>Changes Only</button>
          <button type="button" className={`btn btn-sm ${!changesOnly ? 'btn-primary' : ''}`} aria-pressed={!changesOnly} onClick={() => setChangesOnly(false)}>Full Diff</button>
        </div>
      </div>

      {summary.dispositions.length > 0 && (
        <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--ink-secondary)' }}>
            <ShieldAlert size={13} /> Changes Driven by Critique (v{prevDraft.version} → v{nextDraft.version})
          </div>
          {summary.dispositions.map((disp) => {
            const vendorTheme = disp.vendor ? getVendorTheme(disp.vendor) : null;
            return (
              <div key={disp.findingId} style={{ display: 'flex', flexDirection: 'column', gap: 3, padding: '8px 10px', borderRadius: 8, background: 'var(--surface)', border: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span className={severityPill(disp.severity)} style={BADGE_SM}>{disp.severity}</span>
                  <span className={`pill ${disp.decision === 'accepted' ? 'pill-ok' : ''}`} style={BADGE_SM}>
                    {disp.decision === 'accepted' ? <CheckCircle2 size={10} /> : <XCircle size={10} />} {disp.decision === 'accepted' ? 'Accepted' : 'Rejected'}
                  </span>
                  {vendorTheme && <span style={{ fontSize: 11.5, color: vendorTheme.colorVar, fontWeight: 500 }}>{vendorTheme.label}</span>}
                  <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>{disp.summary}</strong>
                </div>
                <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>{disp.reason}</div>
              </div>
            );
          })}
        </div>
      )}

      {rows.length === 0 ? (
        <div className="card-subtle" style={{ fontSize: 13, color: 'var(--muted)' }}>
          {summary.artifactChanged
            ? `No Markdown text changes between v${prevDraft.version} and v${nextDraft.version}; the HTML prototype was updated.`
            : `No textual changes between v${prevDraft.version} and v${nextDraft.version}.`}
        </div>
      ) : (
        <div role="region" aria-label="Diff lines" style={{ border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden', fontFamily: 'var(--font-mono)', fontSize: 12, lineHeight: 1.55 }}>
          {rows.map((row, idx) => {
            if (row.kind === 'skip') return <div key={`s-${idx}`} style={{ padding: '4px 12px', background: 'var(--surface-subtle)', color: 'var(--muted)', borderBottom: '1px solid var(--border)' }}>··· {row.count} unchanged {row.count === 1 ? 'line' : 'lines'} ···</div>;
            const { line } = row;
            const showSection = line.section && line.section !== lastSection;
            if (line.section) lastSection = line.section;
            const st = LINE_STYLE[line.type];
            return (
              <React.Fragment key={`l-${idx}`}>
                {showSection && <div style={{ padding: '3px 12px', background: 'var(--surface-muted)', color: 'var(--ink-secondary)', fontFamily: 'var(--font-sans)', fontSize: 11, fontWeight: 600 }}>Section: {line.section}</div>}
                <div style={{ display: 'grid', gridTemplateColumns: '40px 40px 18px 1fr', background: st.bg, borderLeft: st.border, padding: '1px 8px' }}>
                  <span style={NUM_COL}>{line.oldLine ?? ''}</span>
                  <span style={NUM_COL}>{line.newLine ?? ''}</span>
                  <span style={{ color: st.color, fontWeight: 700, userSelect: 'none' }}>{st.prefix}</span>
                  <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--ink)' }}>{line.text || ' '}</span>
                </div>
              </React.Fragment>
            );
          })}
        </div>
      )}
    </section>
  );
}
