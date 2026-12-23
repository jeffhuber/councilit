import React, { useEffect, useState } from 'react';
import type { Council, Project, SeatEvaluation } from '@councilit/shared';
import { AlertCircle, Award, Clock, Coins, Folder, Hash, RefreshCw, X } from 'lucide-react';

interface Props {
  council: Council;
  projects: Project[];
  onMoveProject: (projectId: string | null) => Promise<void>;
  onRunRubricJudge?: (allowPaidOverride?: boolean) => Promise<void>;
  runningRubricJudge?: boolean;
  onClose: () => void;
}

export function InspectorDrawer({
  council,
  projects,
  onMoveProject,
  onRunRubricJudge,
  runningRubricJudge,
  onClose,
}: Props) {
  const latestDraft = council.drafts[council.drafts.length - 1] ?? null;
  const openQuestions = council.ownerQueue.filter((q) => q.status === 'open');
  const [paidRubricOptIn, setPaidRubricOptIn] = useState(false);
  useEffect(() => {
    setPaidRubricOptIn(false);
  }, [council.id, council.allowPaidCloudSeats]);
  const rubricEvals = (council.evaluations ?? []).filter(
    (e): e is SeatEvaluation & { scores: NonNullable<SeatEvaluation['scores']> } =>
      e.evaluatorType === 'cross_vendor_rubric' && Boolean(e.scores),
  );
  const needsPaidOptIn = !council.allowPaidCloudSeats;
  const canRunRubric = Boolean(onRunRubricJudge) && !runningRubricJudge && (!needsPaidOptIn || paidRubricOptIn);
  const spent = council.spentUsd ?? 0;
  const cap = council.budgetCapUsd ?? (council.allowPaidCloudSeats ? 10 : 0);
  const pct = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 0;
  const visibleTrace = council.handoffTrace
    .filter((t) => !t.detail.startsWith('hosted_claim:') && !t.detail.startsWith('hosted_release:'))
    .slice(-18)
    .reverse();

  return (
    <aside className="studio-inspector no-print" aria-label="Council inspector">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ fontSize: 12, fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase', color: 'var(--muted)' }}>
          Inspector
        </div>
        <button type="button" className="btn btn-ghost btn-icon" onClick={onClose} title="Close inspector">
          <X size={15} />
        </button>
      </div>

      {openQuestions.length > 0 && (
        <div className="card-subtle" style={{ borderColor: 'var(--warn)', background: 'var(--warn-bg)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, color: 'var(--warn)', marginBottom: 6 }}>
            <AlertCircle size={13} />
            Needs Your Input ({openQuestions.length})
          </div>
          {openQuestions.map((q) => (
            <div key={q.id} style={{ fontSize: 12.5, marginBottom: 6 }}>
              <strong>{q.seatId}:</strong> {q.question}
            </div>
          ))}
        </div>
      )}

      <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, color: 'var(--muted)' }}>
          <Folder size={13} />
          Project
        </div>
        <select
          className="select"
          style={{ padding: '6px 9px', fontSize: 12.5 }}
          value={council.projectId ?? ''}
          onChange={(e) => void onMoveProject(e.target.value || null)}
        >
          <option value="">Unassigned</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
      </div>

      <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, color: 'var(--muted)' }}>
          <Hash size={13} />
          Protocol Details
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span style={{ color: 'var(--muted)' }}>Council ID</span>
          <code style={{ fontFamily: 'var(--font-mono)' }}>{council.id}</code>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span style={{ color: 'var(--muted)' }}>Depth / Round</span>
          <span style={{ fontFamily: 'var(--font-mono)' }}>
            {council.deliberationDepth ?? 'quick'} · R{council.round}/{council.maxRounds}
          </span>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span style={{ color: 'var(--muted)' }}>Brief Rev</span>
          <span style={{ fontFamily: 'var(--font-mono)' }}>rev {council.briefRevision}</span>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span style={{ color: 'var(--muted)' }}>Chair</span>
          <span style={{ fontFamily: 'var(--font-mono)' }}>{council.chairSeatId}</span>
        </div>
        {latestDraft && (
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ color: 'var(--muted)' }}>Draft Hash</span>
            <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{latestDraft.draftHash}</code>
          </div>
        )}
      </div>

      {council.allowPaidCloudSeats && (
        <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 600, color: 'var(--muted)', fontSize: 11.5 }}>
              <Coins size={13} />
              Cloud Budget Cap
            </span>
            <span style={{ fontFamily: 'var(--font-mono)' }}>
              ${spent.toFixed(4)} / ${cap.toFixed(2)}
            </span>
          </div>
          <div style={{ height: 5, borderRadius: 99, background: 'var(--surface-muted)', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${pct}%`, background: pct > 80 ? 'var(--warn)' : 'var(--ok)' }} />
          </div>
        </div>
      )}

      {council.status === 'accepted' && (
        <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, color: 'var(--muted)' }}>
              <Award size={13} />
              Cross-Vendor Rubric
            </span>
            {rubricEvals.length > 0 && onRunRubricJudge && (
              <button
                type="button"
                className="btn btn-sm"
                style={{ padding: '2px 8px', fontSize: 11 }}
                disabled={!canRunRubric}
                title={needsPaidOptIn && !paidRubricOptIn ? 'Confirm hosted API opt-in below to re-run' : undefined}
                onClick={() => void onRunRubricJudge(needsPaidOptIn ? true : undefined)}
              >
                <RefreshCw size={11} />
                {runningRubricJudge ? 'Running...' : 'Re-run'}
              </button>
            )}
          </div>

          {rubricEvals.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {rubricEvals.map((ev) => (
                <div
                  key={ev.id}
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                    padding: '8px 10px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <strong style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ev.seatId}
                    </strong>
                    <span className="pill pill-accent" style={{ padding: '1px 7px', fontSize: 11 }}>
                      {ev.scores.overall.toFixed(1)}/10
                    </span>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    <span className="pill" style={{ padding: '1px 6px', fontSize: 10.5 }}>Acc {ev.scores.accuracy.toFixed(1)}</span>
                    <span className="pill" style={{ padding: '1px 6px', fontSize: 10.5 }}>α {ev.scores.alpha.toFixed(1)}</span>
                    <span className="pill" style={{ padding: '1px 6px', fontSize: 10.5 }}>Crit {ev.scores.critique.toFixed(1)}</span>
                    <span className="pill" style={{ padding: '1px 6px', fontSize: 10.5 }}>Disc {ev.scores.discipline.toFixed(1)}</span>
                  </div>
                  {ev.judgeModelId && (
                    <div style={{ fontSize: 10.5, color: 'var(--muted)', overflowWrap: 'anywhere' }}>
                      Judge: <code style={{ fontFamily: 'var(--font-mono)' }}>{ev.judgeModelId}</code>
                    </div>
                  )}
                  {ev.notes && (
                    <div
                      style={{
                        fontSize: 11.5,
                        color: 'var(--ink-secondary)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                      title={ev.notes}
                    >
                      {ev.notes}
                    </div>
                  )}
                </div>
              ))}
              {onRunRubricJudge && needsPaidOptIn && (
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 11.5, color: 'var(--muted)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={paidRubricOptIn}
                    disabled={Boolean(runningRubricJudge)}
                    onChange={(e) => setPaidRubricOptIn(e.target.checked)}
                    style={{ marginTop: 2 }}
                  />
                  <span>Uses hosted API (~$0.02); requires opt-in</span>
                </label>
              )}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {onRunRubricJudge ? (
                <>
                  {needsPaidOptIn && (
                    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 11.5, color: 'var(--warn)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={paidRubricOptIn}
                        disabled={Boolean(runningRubricJudge)}
                        onChange={(e) => setPaidRubricOptIn(e.target.checked)}
                        style={{ marginTop: 2 }}
                      />
                      <span>Uses hosted API (~$0.02); requires opt-in</span>
                    </label>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!canRunRubric}
                    onClick={() => void onRunRubricJudge(needsPaidOptIn ? true : undefined)}
                  >
                    {runningRubricJudge ? 'Running Cross-Vendor Rubric...' : 'Run Cross-Vendor Rubric'}
                  </button>
                </>
              ) : (
                <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>No rubric scores yet.</div>
              )}
            </div>
          )}
        </div>
      )}

      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', marginBottom: 8 }}>
          <Clock size={13} />
          Audit Trace
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {visibleTrace.map((t) => (
            <div key={t.id} className="card-subtle" style={{ padding: '8px 10px', fontSize: 11.5 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--muted)', fontFamily: 'var(--font-mono)', fontSize: 10.5 }}>
                <span>{t.seatId}</span>
                <span>R{t.round} · {t.stage}</span>
              </div>
              <div style={{ marginTop: 3, color: 'var(--ink-secondary)' }}>{t.detail}</div>
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
}
