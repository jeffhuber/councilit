import React, { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type {
  AnalyticsScope,
  AnalyticsWindow,
  Council,
  CouncilDeltaSummary,
  DecisionImpact,
  DecisionRoiSummary,
  LeaderboardRow,
  OutcomeRetroRating,
  ProblemCategory,
} from '@councilit/shared';
import { ArrowLeft, CheckCircle2, Columns2, Compass, GitCompareArrows, Globe, List, ShieldAlert, Wifi, WifiOff } from 'lucide-react';
import { BlindChoreography, BlindProposalsView, isParticipantSeatLocal } from './BlindChoreography';
import type { CapabilitiesInfo } from './composerConfig';
import { AttachmentsStrip, DesignArtifactFrame, useCouncilImageBindings } from './DesignArtifactFrame';
import { DecisionLedger } from './DecisionLedger';
import { DraftDiffView } from './DraftDiffView';
import { CitationChips, EvidenceLightbox, extractEvidenceCitations } from './EvidenceLightbox';
import { PhaseStepper } from './PhaseStepper';
import { ProposalCompare } from './ProposalCompare';

export type CouncilSubTab = 'canvas' | 'proposals' | 'dispositions' | 'ledger';

export interface CouncilDiagnostics {
  blockerCode: string;
  blockerDetail: string;
  blockerRemediation?: string;
  budgetShortfall?: {
    seatId: string;
    spentUsd: number;
    requiredReservationUsd: number;
    budgetCapUsd: number;
    remainingHeadroomUsd: number;
    shortfallUsd: number;
    recommendedBudgetCapUsd: number;
    exceedsHardMaxCap: boolean;
  };
  assuranceLevel: string;
  relayedContributionCount: number;
  handoffCount: number;
}

interface CanvasProps {
  council: Council;
  ownerKey: string;
  currentUserId?: string;
  isAdmin?: boolean;
  diagnostics?: CouncilDiagnostics | null;
  councilDelta?: CouncilDeltaSummary | null;
  canSwitchToHubChair?: boolean;
  runnerOnline?: boolean;
  runnerStatus?: CapabilitiesInfo['runnerStatus'] | null;
  subTab: CouncilSubTab;
  selectedDraftIdx: number | null;
  onSelectDraftIdx: (idx: number | null) => void;
  onChangeSubTab: (t: CouncilSubTab) => void;
  onUnseal: () => Promise<void>;
  onBlindVote: (seatId: string) => Promise<void>;
  onVerifyCrux: () => Promise<void>;
  onRecordRetro: (rating: OutcomeRetroRating, notes: string) => Promise<void>;
  onRecordDecisionImpact?: (impact: DecisionImpact) => Promise<void>;
  onFollowUp?: (question: string) => Promise<boolean>;
  onRecoverChair?: (action: 'retry_assignment' | 'reassign_chair' | 'open_critique', chair?: string, budgetCapUsd?: number) => Promise<void>;
}

const RETRO_LABELS: Record<OutcomeRetroRating, string> = {
  held_up: 'Held Up',
  mixed: 'Mixed',
  reversed: 'Reversed',
};

const DECISION_IMPACT_OPTIONS: ReadonlyArray<{ value: DecisionImpact; label: string }> = [
  { value: 'changed', label: 'Changed my choice' },
  { value: 'refined', label: 'Refined my plan' },
  { value: 'confirmed', label: 'Confirmed my view' },
  { value: 'no_impact', label: 'No impact' },
];

function formatRunnerTimestamp(iso?: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().replace('T', ' ').slice(0, 16)} UTC` : null;
}

function detectSpendCapGuidance(council: Council, diagnostics?: CouncilDiagnostics | null) {
  if (council.status === 'accepted' || council.status === 'killed' || council.status === 'ready_to_accept') return null;
  const candidates: string[] = diagnostics ? [diagnostics.blockerCode, diagnostics.blockerDetail, diagnostics.blockerRemediation ?? ''] : [];
  for (const list of Object.values(council.seatLimitations ?? {})) {
    for (const lim of list) {
      if (lim.briefRevision === undefined || lim.briefRevision === council.briefRevision) candidates.push(lim.code, lim.message);
    }
  }
  const latestDraftAt = council.drafts.filter((d) => d.briefRevision === council.briefRevision).at(-1)?.createdAt ?? '';
  if (council.status === 'round1_blind' || council.status === 'synthesizing' || council.status === 'critiquing' || council.status === 'revising' || council.status === 'degraded') {
    for (let i = council.handoffTrace.length - 1; i >= 0; i -= 1) {
      const t = council.handoffTrace[i]!;
      if (t.stage === 'skipped' && t.round >= council.round && (!latestDraftAt || t.createdAt >= latestDraftAt)) candidates.push(t.detail);
    }
  }
  for (const text of candidates) {
    if (/\bworkspace_daily_cap\b|workspace 24-hour hosted spend/i.test(text)) {
      return {
        kind: 'workspace_daily_cap' as const,
        title: 'Workspace 24h Hosted Spend Cap Reached',
        detail: 'This workspace reached its isolated 24-hour hosted cloud spend limit. Other workspaces are unaffected.',
        remediation: 'Wait for the rolling 24-hour spend window to reset, or continue using local runner or manual seats.',
      };
    }
    if (/\bdaily_cap\b|\bhub_daily_spend_cap_reached\b|global hub daily hosted spend/i.test(text)) {
      return {
        kind: 'daily_cap' as const,
        title: 'Shared Hub Daily Spend Cap Reached',
        detail: 'Hosted cloud seats are temporarily paused because this Hub reached today’s shared 24-hour spend safety limit.',
        remediation: 'Wait for the rolling 24-hour window to reset, or switch to local runner or manual seats if configured.',
      };
    }
  }
  return null;
}

export function DecisionCanvas({ council, ownerKey, currentUserId, isAdmin, diagnostics, councilDelta, canSwitchToHubChair, runnerOnline, runnerStatus, subTab, selectedDraftIdx, onSelectDraftIdx, onChangeSubTab, onUnseal, onBlindVote, onVerifyCrux, onRecordRetro, onRecordDecisionImpact, onFollowUp, onRecoverChair }: CanvasProps) {
  const [verifyingCrux, setVerifyingCrux] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [retroRating, setRetroRating] = useState<OutcomeRetroRating | null>(council.outcomeRetro?.rating ?? null);
  const [retroNotes, setRetroNotes] = useState(council.outcomeRetro?.notes ?? '');
  const [savingRetro, setSavingRetro] = useState(false);
  const [savingImpact, setSavingImpact] = useState<{ councilId: string; impact: DecisionImpact } | null>(null);
  const [followUpText, setFollowUpText] = useState('');
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [uiState, setUiState] = useState<{
    councilId: string;
    lightboxAttachmentId: string | null;
    showDraftDiff: boolean;
    proposalViewMode: 'list' | 'compare';
  }>({ councilId: council.id, lightboxAttachmentId: null, showDraftDiff: false, proposalViewMode: 'list' });
  useEffect(() => {
    setRetroRating(council.outcomeRetro?.rating ?? null);
    setRetroNotes(council.outcomeRetro?.notes ?? '');
    setFollowUpText('');
  }, [council.id, council.outcomeRetro?.rating, council.outcomeRetro?.notes]);
  useEffect(() => {
    setUiState({ councilId: council.id, lightboxAttachmentId: null, showDraftDiff: false, proposalViewMode: 'list' });
  }, [council.id]);
  const sameCouncil = uiState.councilId === council.id;
  const lightboxAttachmentId = sameCouncil ? uiState.lightboxAttachmentId : null;
  const showDraftDiff = sameCouncil ? uiState.showDraftDiff : false;
  const proposalViewMode = sameCouncil ? uiState.proposalViewMode : 'list';
  const patchUiState = (patch: Partial<Omit<typeof uiState, 'councilId'>>) =>
    setUiState((prev) => ({
      ...(prev.councilId === council.id ? prev : { lightboxAttachmentId: null, showDraftDiff: false, proposalViewMode: 'list' as const }),
      councilId: council.id,
      ...patch,
    }));
  const imageUris = useCouncilImageBindings(council, ownerKey);
  const latestIdx = council.drafts.length - 1;
  const activeDraft =
    latestIdx >= 0
      ? council.drafts[selectedDraftIdx !== null && selectedDraftIdx <= latestIdx ? selectedDraftIdx : latestIdx]
      : null;
  const draftCitations = useMemo(
    () => (activeDraft ? extractEvidenceCitations(activeDraft.markdown, council.attachments ?? []) : []),
    [activeDraft, council.attachments],
  );
  const findingCitationsById = useMemo(() => {
    if (subTab !== 'dispositions' || !council.attachments?.length) return null;
    return new Map(
      council.findings.map((f) => [f.id, extractEvidenceCitations(`${f.summary}\n${f.evidence}`, council.attachments ?? [])]),
    );
  }, [subTab, council.findings, council.attachments]);
  const nonStaleProposals = council.contributions.filter((c) => c.kind === 'proposal' && !c.stale);
  const comparableProposals = nonStaleProposals.filter((c) => c.round === 1);
  const showProposalCompare = proposalViewMode === 'compare' && comparableProposals.length >= 2;
  const showingDraftDiff = showDraftDiff && council.drafts.length >= 2;
  const minDraftVersion = council.drafts.length > 0 ? Math.min(...council.drafts.map((d) => d.version)) : 1;
  const maxDraftVersion = council.drafts.length > 0 ? Math.max(...council.drafts.map((d) => d.version)) : 1;

  const isInFlight =
    council.status === 'round1_blind' || council.status === 'synthesizing' || council.status === 'critiquing';
  const blockingCount = council.findings.filter((f) => f.severity === 'P0' || f.severity === 'P1').length;
  const hasSealedR1 = council.contributions.some((c) => c.sealed && !c.stale);
  const canRecoverChair = Boolean(
    isAdmin &&
      onRecoverChair &&
      !council.paused &&
      !hasSealedR1 &&
      (council.status === 'degraded' || council.status === 'synthesizing' || council.status === 'revising') &&
      (council.drafts.length > 0 || council.assignments.some((a) => a.phase === 'synthesizing' && a.briefRevision === council.briefRevision)),
  );
  const latestDraftObj = council.drafts[latestIdx] ?? null;
  const hasEligiblePeerCritic = council.seats.some((s) => isParticipantSeatLocal(council, s.seatId));
  const canOpenThoroughCritique = Boolean(
    isAdmin &&
      onRecoverChair &&
      !council.paused &&
      hasEligiblePeerCritic &&
      council.deliberationDepth === 'thorough' &&
      (council.status === 'needs_evidence' || council.status === 'needs_preference') &&
      latestDraftObj &&
      latestDraftObj.briefRevision === council.briefRevision &&
      council.round < Math.min(council.maxRounds, 2) &&
      !council.assignments.some((a) => a.phase === 'critiquing' && a.briefRevision === council.briefRevision && a.draftHash === latestDraftObj.draftHash),
  );
  const hasBlockerBanner = Boolean((diagnostics && diagnostics.blockerCode !== 'NONE') || council.status === 'degraded');
  const usesRunnerSeats = council.seats.some((s) => s.wakeMode === 'push_runner');
  const chairUsesRunner = council.seats.some((s) => s.seatId === council.chairSeatId && s.wakeMode === 'push_runner');
  const isTerminalCouncil = council.status === 'accepted' || council.status === 'killed';
  const hasPendingRunnerWork =
    council.assignments.some(
      (a) =>
        a.status === 'active' &&
        a.briefRevision === council.briefRevision &&
        council.seats.some((s) => s.seatId === a.seatId && s.wakeMode === 'push_runner'),
    ) ||
    (usesRunnerSeats && isInFlight);
  const runnerOfflineFlag =
    diagnostics?.blockerCode === 'RUNNER_OFFLINE' ||
    (hasPendingRunnerWork &&
      !isTerminalCouncil &&
      (runnerStatus != null ? !runnerStatus.online : runnerOnline === false));
  const runnerLastHeartbeat = formatRunnerTimestamp(runnerStatus?.lastSeenAt ?? runnerStatus?.connectedAt ?? null);
  const showStandaloneRunnerOffline = runnerOfflineFlag && diagnostics?.blockerCode !== 'RUNNER_OFFLINE';
  const showRunnerOnlineStrip =
    usesRunnerSeats && !isTerminalCouncil && !runnerOfflineFlag && (runnerStatus?.online === true || runnerOnline === true);
  const spendCapGuidance = useMemo(() => detectSpendCapGuidance(council, diagnostics), [council, diagnostics]);
  const isSavingImpact = savingImpact?.councilId === council.id;
  const decisionImpactCard = isTerminalCouncil ? (
    <div className="card-subtle no-print" style={{ padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--ink-secondary)' }}>
          Did this council change your decision?
        </span>
        {isSavingImpact ? (
          <span className="pill">Saving...</span>
        ) : council.decisionImpact ? (
          <span className="pill pill-ok">
            <CheckCircle2 size={11} /> Saved
          </span>
        ) : null}
      </div>
      <div role="group" aria-label="Did this council change your decision?" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {DECISION_IMPACT_OPTIONS.map((opt) => {
          const active = council.decisionImpact?.impact === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
              aria-pressed={active}
              disabled={isSavingImpact || !onRecordDecisionImpact}
              onClick={async () => {
                if (!onRecordDecisionImpact || active) return;
                const targetId = council.id;
                setSavingImpact({ councilId: targetId, impact: opt.value });
                try {
                  await onRecordDecisionImpact(opt.value);
                } finally {
                  setSavingImpact((cur) => (cur?.councilId === targetId ? null : cur));
                }
              }}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  ) : null;

  return (
    <div className="editorial-measure">
      <PhaseStepper council={council} />

      <div className="no-print" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 18 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className={`btn btn-sm ${subTab === 'canvas' ? 'btn-primary' : ''}`} onClick={() => onChangeSubTab('canvas')}>
            Decision Brief {activeDraft ? `(v${activeDraft.version})` : ''}
          </button>
          <button type="button" className={`btn btn-sm ${subTab === 'proposals' ? 'btn-primary' : ''}`} onClick={() => onChangeSubTab('proposals')}>
            Blind Proposals ({nonStaleProposals.length})
          </button>
          <button type="button" className={`btn btn-sm ${subTab === 'dispositions' ? 'btn-primary' : ''}`} onClick={() => onChangeSubTab('dispositions')}>
            Dispositions ({council.findings.length})
            {blockingCount > 0 && (
              <span
                className={`pill ${subTab === 'dispositions' ? '' : 'pill-accent'}`}
                style={{
                  padding: '0 6px',
                  fontSize: 10.5,
                  ...(subTab === 'dispositions'
                    ? { background: 'rgba(255, 255, 255, 0.22)', color: 'var(--accent-fg)', borderColor: 'transparent' }
                    : {}),
                }}
              >
                {blockingCount} P0/P1
              </span>
            )}
          </button>
          <button type="button" className={`btn btn-sm ${subTab === 'ledger' ? 'btn-primary' : ''}`} onClick={() => onChangeSubTab('ledger')}>
            Decision Ledger
          </button>
        </div>

        {subTab === 'canvas' && council.drafts.length > 1 && (
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
            {council.drafts.map((d, idx) => (
              <button
                key={d.draftHash}
                type="button"
                className={`btn btn-sm ${!showingDraftDiff && activeDraft?.version === d.version ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => {
                  patchUiState({ showDraftDiff: false });
                  onSelectDraftIdx(idx);
                }}
              >
                v{d.version}
              </button>
            ))}
            <button
              type="button"
              className={`btn btn-sm ${showingDraftDiff ? 'btn-primary' : ''}`}
              aria-pressed={showingDraftDiff}
              onClick={() => patchUiState({ showDraftDiff: !showingDraftDiff })}
            >
              <GitCompareArrows size={13} />
              Compare Versions (v{minDraftVersion} → v{maxDraftVersion})
            </button>
          </div>
        )}
      </div>

      {subTab === 'canvas' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {(hasBlockerBanner || canOpenThoroughCritique) && (
            <div className="card" style={{ borderLeft: '4px solid var(--warn)', background: 'var(--warn-bg)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <ShieldAlert size={16} style={{ color: 'var(--warn)' }} />
                  <strong>{hasBlockerBanner ? 'Chair / Quorum Action Needed' : 'Round-2 Peer Critique Required'}</strong>
                  {diagnostics?.blockerCode && diagnostics.blockerCode !== 'NONE' && (
                    <span className="pill" style={{ fontSize: 11, fontFamily: 'var(--font-mono)' }}>{diagnostics.blockerCode}</span>
                  )}
                </div>
                {diagnostics && (
                  <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    Assurance: {diagnostics.assuranceLevel.replaceAll('_', ' ')}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 13, color: 'var(--ink)' }}>
                {hasBlockerBanner
                  ? diagnostics?.blockerDetail || 'This council is degraded or stalled awaiting Chair synthesis.'
                  : 'Draft v1 paused before peer review. Open Round-2 critique so participating seats can challenge the draft.'}
              </div>
              {hasBlockerBanner && diagnostics?.blockerRemediation && (
                <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginTop: 4 }}>
                  Next action: {diagnostics.blockerRemediation}
                </div>
              )}
              {diagnostics?.blockerCode === 'RUNNER_OFFLINE' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6, fontSize: 12, color: 'var(--ink-secondary)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="pill pill-warn" style={{ fontSize: 11 }}>
                      <WifiOff size={11} /> Local Runner Offline
                    </span>
                    <span style={{ color: 'var(--muted)' }}>
                      Last heartbeat: {runnerLastHeartbeat ?? 'not yet seen'}
                    </span>
                  </div>
                  <div>
                    Run <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>councilit-runner doctor</code> on your machine to verify pairing &amp; CLIs, restart the runner, or switch Chair / retry below.
                  </div>
                </div>
              )}
              {diagnostics && (diagnostics.relayedContributionCount > 0 || diagnostics.handoffCount > 0) && (
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  External material recorded: {diagnostics.relayedContributionCount} relayed contribution(s), {diagnostics.handoffCount} Chair handoff(s).
                </div>
              )}
              {(canRecoverChair || canOpenThoroughCritique) && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                  {canRecoverChair &&
                    diagnostics?.blockerCode === 'BUDGET_EXCEEDED' &&
                    diagnostics.budgetShortfall &&
                    !diagnostics.budgetShortfall.exceedsHardMaxCap && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={recovering}
                        onClick={async () => {
                          setRecovering(true);
                          try {
                            await onRecoverChair!('retry_assignment', undefined, diagnostics.budgetShortfall!.recommendedBudgetCapUsd);
                          } finally {
                            setRecovering(false);
                          }
                        }}
                      >
                        Raise Cap to ${diagnostics.budgetShortfall.recommendedBudgetCapUsd.toFixed(2)} &amp; Retry Chair
                      </button>
                    )}
                  {canRecoverChair && (
                    <button
                      type="button"
                      className={`btn btn-sm ${diagnostics?.blockerCode === 'BUDGET_EXCEEDED' && diagnostics.budgetShortfall && !diagnostics.budgetShortfall.exceedsHardMaxCap ? '' : 'btn-primary'}`}
                      disabled={recovering}
                      onClick={async () => { setRecovering(true); try { await onRecoverChair!('retry_assignment'); } finally { setRecovering(false); } }}
                    >
                      Retry Chair Assignment
                    </button>
                  )}
                  {canRecoverChair && canSwitchToHubChair && council.chairSeatId !== 'hub-chair' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={recovering}
                      onClick={async () => { setRecovering(true); try { await onRecoverChair!('reassign_chair', 'hub-chair'); } finally { setRecovering(false); } }}
                    >
                      Switch to Built-in Hub Chair
                    </button>
                  )}
                  {canOpenThoroughCritique && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={recovering}
                      onClick={async () => { setRecovering(true); try { await onRecoverChair!('open_critique'); } finally { setRecovering(false); } }}
                    >
                      Open Round-2 Peer Critique
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {spendCapGuidance && (
            <div role="status" className="card" style={{ borderLeft: '4px solid var(--warn)', background: 'var(--warn-bg)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <ShieldAlert size={15} style={{ color: 'var(--warn)' }} />
                <strong>{spendCapGuidance.title}</strong>
                <span className="pill" style={{ fontSize: 11, fontFamily: 'var(--font-mono)' }}>{spendCapGuidance.kind}</span>
              </div>
              <div style={{ fontSize: 13, color: 'var(--ink)' }}>{spendCapGuidance.detail}</div>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginTop: 4 }}>
                Recovery: {spendCapGuidance.remediation}
              </div>
            </div>
          )}
          {showStandaloneRunnerOffline && (
            <div role="status" className="card" style={{ borderLeft: '4px solid var(--warn)', background: 'var(--warn-bg)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <WifiOff size={15} style={{ color: 'var(--warn)' }} />
                  <strong>Local Runner Offline</strong>
                  {runnerStatus?.hostname && <span className="pill" style={{ fontSize: 11, fontFamily: 'var(--font-mono)' }}>{runnerStatus.hostname}</span>}
                </div>
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Last heartbeat: {runnerLastHeartbeat ?? 'not yet seen'}</span>
              </div>
              <div style={{ fontSize: 13, color: 'var(--ink)' }}>This council uses local runner seat(s) and is waiting for your machine’s Local Runner to reconnect.</div>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginTop: 4 }}>
                Run <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>councilit-runner doctor</code> to check pairing and CLI health, restart the runner to resume automatically, or switch Chair / retry.
              </div>
              {canRecoverChair && chairUsesRunner && !hasBlockerBanner && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                  <button type="button" className="btn btn-sm btn-primary" disabled={recovering} onClick={async () => { setRecovering(true); try { await onRecoverChair!('retry_assignment'); } finally { setRecovering(false); } }}>
                    Retry Chair Assignment
                  </button>
                  {canSwitchToHubChair && council.chairSeatId !== 'hub-chair' && (
                    <button type="button" className="btn btn-sm" disabled={recovering} onClick={async () => { setRecovering(true); try { await onRecoverChair!('reassign_chair', 'hub-chair'); } finally { setRecovering(false); } }}>
                      Switch to Built-in Hub Chair
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {showRunnerOnlineStrip && (
            <div className="card-subtle" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, padding: '8px 12px', fontSize: 12 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--ink)' }}>
                <Wifi size={13} style={{ color: 'var(--ok)' }} />
                <strong>Local Runner Online</strong>
                {runnerStatus?.hostname && <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--muted)' }}>{runnerStatus.hostname}</code>}
              </span>
              {runnerLastHeartbeat && (
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Last heartbeat: {runnerLastHeartbeat}</span>
              )}
            </div>
          )}
          {isInFlight && <BlindChoreography council={council} onUnseal={onUnseal} />}

          <AttachmentsStrip council={council} imageUris={imageUris} ownerKey={ownerKey} onOpenAttachment={(id) => patchUiState({ lightboxAttachmentId: id })} />

          {council.constraints.length > 0 && (
            <div className="card-subtle">
              <div style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--muted)', marginBottom: 8 }}>
                Locked Constraints · Brief Rev {council.briefRevision}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {council.constraints.map((c, idx) => (
                  <span key={idx} className="pill" style={{ background: 'var(--surface)', color: 'var(--ink)' }}>
                    {c}
                  </span>
                ))}
              </div>
              {council.contributions.some((c) => c.kind === 'owner_steer' && c.actorName) && (
                <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {council.contributions.filter((c) => c.kind === 'owner_steer' && c.actorName).slice(-4).map((s) => (
                    <div key={s.id} style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      <strong>{s.actorName}:</strong> {s.body}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeDraft ? (
            <>
              {showingDraftDiff && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="no-print" style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button type="button" className="btn btn-sm" onClick={() => patchUiState({ showDraftDiff: false })}>
                      <ArrowLeft size={13} /> Back to Brief
                    </button>
                  </div>
                  <DraftDiffView council={council} fromVersion={minDraftVersion} toVersion={maxDraftVersion} />
                </div>
              )}
              {!showingDraftDiff && (
              <article className="card" style={{ padding: '26px 28px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 16, paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <span className="pill pill-accent">Draft v{activeDraft.version}</span>
                    {council.accepted?.draftHash === activeDraft.draftHash && (
                      <span className="pill pill-ok">
                        <CheckCircle2 size={12} /> Accepted{council.accepted.ownerName ? ` by ${council.accepted.ownerName}` : ''} (Text Only)
                      </span>
                    )}
                    <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>{activeDraft.versionNote}</span>
                  </div>
                  <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5, color: 'var(--muted)' }}>
                    {activeDraft.draftHash}
                  </code>
                </div>
                <div className="prose">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{activeDraft.markdown}</ReactMarkdown>
                </div>
                {draftCitations.length > 0 && (
                  <div className="no-print" style={{ marginTop: 18, paddingTop: 12, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--muted)' }}>
                      Cited Evidence ({draftCitations.length})
                    </div>
                    <CitationChips citations={draftCitations} onOpenAttachment={(id) => patchUiState({ lightboxAttachmentId: id })} />
                  </div>
                )}
                {activeDraft.artifactHtml && (
                  <div style={{ marginTop: 20 }}>
                    <DesignArtifactFrame
                      council={council}
                      artifactHtml={activeDraft.artifactHtml}
                      label={`Draft v${activeDraft.version}`}
                      seatId={activeDraft.chairSeatId}
                      exportQuery={`?draftVersion=${activeDraft.version}`}
                      imageUris={imageUris}
                      ownerKey={ownerKey}
                    />
                  </div>
                )}
              </article>
              )}

              <div className="card-subtle" style={{ borderLeft: '3px solid var(--accent)', padding: '14px 18px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--accent)', marginBottom: 6 }}>
                  <Compass size={13} />
                  What Could Change the Decision
                </div>
                <div style={{ fontSize: 14, color: 'var(--ink)' }}>{activeDraft.whatCouldChange}</div>
                {council.status === 'needs_evidence' &&
                  council.dataClass !== 'confidential' &&
                  activeDraft.version === council.drafts[latestIdx]?.version && (
                  <div className="no-print" style={{ marginTop: 12 }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={verifyingCrux || council.paused}
                      onClick={async () => {
                        setVerifyingCrux(true);
                        try {
                          await onVerifyCrux();
                        } finally {
                          setVerifyingCrux(false);
                        }
                      }}
                    >
                      <Globe size={13} />
                      {verifyingCrux ? 'Launching Web Verification...' : 'Verify Crux with Live Web Search'}
                    </button>
                  </div>
                )}
              </div>

              {councilDelta && councilDelta.verdict !== 'in_progress' && (selectedDraftIdx === null || selectedDraftIdx === council.drafts.length - 1) && (
                <div className="card-subtle" style={{ padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--ink-secondary)' }}>
                      Council Value-Add (vs. Single AI)
                    </span>
                    <span className={`pill ${councilDelta.verdict === 'material_improvement' ? 'pill-ok' : councilDelta.verdict === 'corroborated' ? 'pill-accent' : 'pill-warn'}`}>
                      {councilDelta.verdict === 'material_improvement'
                        ? 'Material Improvement'
                        : councilDelta.verdict === 'corroborated'
                          ? `${councilDelta.distinctVendors}-Vendor Corroborated`
                          : 'Single Perspective'}
                    </span>
                  </div>
                  <div style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--ink)' }}>{councilDelta.headline}</div>
                  {councilDelta.highlights.length > 0 && (
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: 'var(--ink-secondary)', display: 'flex', flexDirection: 'column', gap: 3 }}>
                      {councilDelta.highlights.map((h, i) => <li key={i}>{h}</li>)}
                    </ul>
                  )}
                  {councilDelta.participantScores.length > 0 && (
                    <div style={{ overflowX: 'auto' }}>
                      <table className="studio-table" style={{ fontSize: 12 }}>
                        <thead>
                          <tr>
                            <th>Participant</th>
                            <th>Vendor / Model</th>
                            <th>Score</th>
                            <th>P0/P1 Accepted</th>
                            <th>Solo Catches</th>
                            <th>Spend</th>
                          </tr>
                        </thead>
                        <tbody>
                          {councilDelta.participantScores.map((p) => (
                            <tr key={p.seatId}>
                              <td style={{ fontWeight: 600 }}>
                                {p.seatId} {p.blindWinner ? <span className="pill pill-ok" style={{ marginLeft: 4 }}>Blind Winner</span> : null}
                              </td>
                              <td>{p.vendor} · <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{p.modelId}</code></td>
                              <td style={{ fontWeight: 600 }}>
                                {p.rubricOverall != null ? `${p.rubricOverall.toFixed(1)}/10 rubric` : `${p.contributionScore}/100`}
                              </td>
                              <td>{p.p0p1Accepted}/{p.p0p1Raised}</td>
                              <td>{p.soloCatches}</td>
                              <td>${p.costUsd.toFixed(3)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {decisionImpactCard}

              {council.status === 'accepted' && (!council.accepted || activeDraft.draftHash === council.accepted.draftHash) && (
                <div className="card-subtle no-print" style={{ padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--ink-secondary)' }}>
                      Did this decision hold up?
                    </span>
                    {council.outcomeRetro && (
                      <span className={`pill ${council.outcomeRetro.rating === 'held_up' ? 'pill-ok' : council.outcomeRetro.rating === 'reversed' ? 'pill-danger' : 'pill-warn'}`}>
                        Tagged as {RETRO_LABELS[council.outcomeRetro.rating]} by {council.outcomeRetro.ratedByName || council.outcomeRetro.ratedBy} on{' '}
                        {new Date(council.outcomeRetro.ratedAt).toLocaleDateString()}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    {(['held_up', 'mixed', 'reversed'] as const).map((r) => (
                      <button key={r} type="button" className={`btn btn-sm ${retroRating === r ? 'btn-primary' : ''}`} onClick={() => setRetroRating(r)}>
                        {RETRO_LABELS[r]}
                      </button>
                    ))}
                    <input
                      className="input"
                      style={{ flex: '1 1 220px', minWidth: 180, padding: '5px 9px', fontSize: 12.5 }}
                      maxLength={500}
                      value={retroNotes}
                      onChange={(e) => setRetroNotes(e.target.value)}
                      placeholder="Optional 30/90-day outcome note..."
                    />
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!retroRating || savingRetro}
                      onClick={async () => {
                        if (!retroRating) return;
                        setSavingRetro(true);
                        try { await onRecordRetro(retroRating, retroNotes); } finally { setSavingRetro(false); }
                      }}
                    >
                      {savingRetro ? 'Saving...' : 'Save'}
                    </button>
                  </div>
                </div>
              )}

              {council.status === 'accepted' && onFollowUp && (
                <div className="card-subtle no-print" style={{ padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--ink-secondary)' }}>
                    Ask a Follow-Up Question (inherits accepted decision &amp; {(council.attachments ?? []).filter((a) => !a.restrictedSeats).length} attached file(s)
                    {council.allowPaidCloudSeats ? ` · authorizes paid seats up to $${council.budgetCapUsd.toFixed(2)}` : ''})
                  </span>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <input
                      className="input"
                      style={{ flex: '1 1 260px', minWidth: 200, padding: '6px 10px', fontSize: 13 }}
                      value={followUpText}
                      onChange={(e) => setFollowUpText(e.target.value)}
                      placeholder="e.g. Compare vendor warranties for the top 2 options..."
                    />
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={followUpText.trim().length < 5 || sendingFollowUp}
                      onClick={async () => {
                        const q = followUpText.trim();
                        if (q.length < 5) return;
                        setSendingFollowUp(true);
                        try {
                          const ok = await onFollowUp(q);
                          if (ok) setFollowUpText('');
                        } finally {
                          setSendingFollowUp(false);
                        }
                      }}
                    >
                      {sendingFollowUp ? 'Starting...' : 'Ask Follow-Up'}
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : !isInFlight ? (
            <>
              <div className="card" style={{ color: 'var(--muted)' }}>
                Awaiting Chair synthesis draft.
              </div>
              {decisionImpactCard}
            </>
          ) : null}
        </div>
      )}

      {subTab === 'proposals' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {comparableProposals.length >= 2 && (
            <div className="no-print" role="group" aria-label="Proposal view mode" style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
              <button
                type="button"
                className={`btn btn-sm ${!showProposalCompare ? 'btn-primary' : ''}`}
                aria-pressed={!showProposalCompare}
                onClick={() => patchUiState({ proposalViewMode: 'list' })}
              >
                <List size={13} /> List
              </button>
              <button
                type="button"
                className={`btn btn-sm ${showProposalCompare ? 'btn-primary' : ''}`}
                aria-pressed={showProposalCompare}
                onClick={() => patchUiState({ proposalViewMode: 'compare' })}
              >
                <Columns2 size={13} /> Compare Side-by-Side
              </button>
            </div>
          )}
          {showProposalCompare ? (
            <ProposalCompare council={council} currentUserId={currentUserId} onBlindVote={onBlindVote} />
          ) : (
            <BlindProposalsView council={council} imageUris={imageUris} ownerKey={ownerKey} currentUserId={currentUserId} onBlindVote={onBlindVote} />
          )}
        </div>
      )}

      {subTab === 'dispositions' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <div style={{ fontFamily: 'var(--font-serif)', fontSize: 19, fontWeight: 600 }}>Dispositions Ledger</div>
            <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
              Every P0/P1 peer critique must be explicitly accepted or rejected with rationale before convergence (anti-whitewashing).
            </div>
          </div>
          {council.findings.length === 0 ? (
            <div className="card" style={{ color: 'var(--muted)' }}>
              No P0–P2 peer critique findings logged yet. Use Thorough Critique mode for automatic Round-2 peer review.
            </div>
          ) : (
            council.findings.map((f) => {
              const sevClass = f.severity === 'P0' ? 'pill-danger' : f.severity === 'P1' ? 'pill-warn' : '';
              const stClass = f.status === 'accepted' ? 'pill-ok' : f.status === 'rejected' ? 'pill-danger' : 'pill-warn';
              const findingCitations = findingCitationsById?.get(f.id) ?? [];
              return (
                <div key={f.id} className="card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className={`pill ${sevClass}`}>
                        <ShieldAlert size={11} /> {f.severity}
                      </span>
                      <strong style={{ fontSize: 13.5 }}>{f.seatId}</strong>
                      <span style={{ fontSize: 12, color: 'var(--muted)', fontFamily: 'var(--font-mono)' }}>{f.modelId}</span>
                    </div>
                    <span className={`pill ${stClass}`}>{f.status}</span>
                  </div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{f.summary}</div>
                  <div style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 4 }}>{f.evidence}</div>
                  {findingCitations.length > 0 && (
                    <div className="no-print" style={{ marginTop: 10 }}>
                      <CitationChips citations={findingCitations} onOpenAttachment={(id) => patchUiState({ lightboxAttachmentId: id })} />
                    </div>
                  )}
                  {f.dispositionReason && (
                    <div className="card-subtle" style={{ marginTop: 10, fontSize: 12.5 }}>
                      <strong>Chair Disposition:</strong> {f.dispositionReason}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {subTab === 'ledger' && <DecisionLedger council={council} />}

      <EvidenceLightbox
        council={council}
        attachmentId={lightboxAttachmentId}
        imageUris={imageUris}
        ownerKey={ownerKey}
        onClose={() => patchUiState({ lightboxAttachmentId: null })}
        onSelectAttachment={(id) => patchUiState({ lightboxAttachmentId: id })}
      />
    </div>
  );
}

export function AnalyticsView({
  leaderboard,
  roiSummary,
  categoryFilter,
  onChangeCategory,
  windowFilter = 'all',
  onChangeWindow,
  scopeFilter = 'workspace',
  onChangeScope,
  globalOptIn = false,
  optedInWorkspaceCount,
  isAdmin = false,
  onToggleGlobalOptIn,
}: {
  leaderboard: LeaderboardRow[];
  roiSummary?: DecisionRoiSummary | null;
  categoryFilter: ProblemCategory | '';
  onChangeCategory: (c: ProblemCategory | '') => void;
  windowFilter?: AnalyticsWindow;
  onChangeWindow?: (w: AnalyticsWindow) => void;
  scopeFilter?: AnalyticsScope;
  onChangeScope?: (s: AnalyticsScope) => void;
  globalOptIn?: boolean;
  optedInWorkspaceCount?: number;
  isAdmin?: boolean;
  onToggleGlobalOptIn?: (next: boolean) => Promise<void>;
}) {
  const [savingOptIn, setSavingOptIn] = useState(false);
  const kpis = [
    { label: 'P0/P1 Revision Lift', value: roiSummary?.p0p1RevisionLiftRate != null ? `${roiSummary.p0p1RevisionLiftRate}%` : '—', sub: roiSummary ? `${roiSummary.p0p1RevisionLiftCount}/${roiSummary.critiquedCouncils} critiqued` : '' },
    { label: 'Unique Catches', value: roiSummary ? String(roiSummary.uniqueCatchCount) : '—', sub: 'solo peer findings' },
    { label: 'Attention Compression', value: roiSummary?.attentionCompressionRatio != null ? `${roiSummary.attentionCompressionRatio}x` : '—', sub: 'AI units / human touch' },
    { label: 'Avg Cost / Decision', value: roiSummary?.avgCostPerVerifiedDecisionUsd != null ? `$${roiSummary.avgCostPerVerifiedDecisionUsd.toFixed(3)}` : '—', sub: roiSummary ? `$${roiSummary.totalSpendUsd.toFixed(2)} total spend` : '' },
    { label: 'Held-Up Rate', value: roiSummary?.retro.heldUpRate != null ? `${roiSummary.retro.heldUpRate}%` : '—', sub: roiSummary ? `${roiSummary.retro.heldUp}/${roiSummary.retro.totalRated} retro tagged` : '' },
  ];

  const fmtDim = (v: number | null | undefined) => (typeof v === 'number' ? v.toFixed(1) : '—');

  return (
    <div className="editorial-measure" style={{ maxWidth: 1080 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: 12, marginBottom: 18 }}>
        <div>
          <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 26, fontWeight: 500, margin: '0 0 4px' }}>
            Participant &amp; Model Leaderboard
          </h1>
          <div style={{ fontSize: 13.5, color: 'var(--muted)' }}>
            Unbiased blind win rates, P0/P1 critique acceptance, solo catches, cross-vendor rubric scores, and spend per seat.
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          {onChangeScope && (
            <div style={{ display: 'flex', gap: 4 }}>
              {([['me', 'Me'], ['workspace', 'Workspace'], ['global', 'Global']] as const).map(([s, label]) => (
                <button
                  key={s}
                  type="button"
                  className={`btn btn-sm ${scopeFilter === s ? 'btn-primary' : ''}`}
                  onClick={() => onChangeScope(s)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {onChangeWindow && (
            <div style={{ display: 'flex', gap: 4 }}>
              {([['7d', '7d'], ['30d', '30d'], ['all', 'All time']] as const).map(([w, label]) => (
                <button
                  key={w}
                  type="button"
                  className={`btn btn-sm ${windowFilter === w ? 'btn-primary' : ''}`}
                  onClick={() => onChangeWindow(w)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <select
            className="select"
            style={{ width: 175 }}
            value={categoryFilter}
            onChange={(e) => onChangeCategory(e.target.value as ProblemCategory | '')}
          >
            <option value="">All Categories</option>
            <option value="ui_design">UI / UX Design</option>
            <option value="consumer">Consumer</option>
            <option value="code_review">Code Review</option>
            <option value="hardware">Hardware</option>
            <option value="strategy">Strategy</option>
            <option value="general">General</option>
          </select>
        </div>
      </div>
      {scopeFilter === 'global' && (
        <div className="card-subtle" style={{ padding: '10px 14px', marginBottom: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, fontSize: 12.5 }}>
          <span style={{ color: 'var(--ink-secondary)' }}>
            Anonymized global model aggregates across opted-in workspaces ({optedInWorkspaceCount ?? 0} opted in; zero prompts, titles, or custom seat names shared).
          </span>
          {isAdmin && onToggleGlobalOptIn && (
            <button
              type="button"
              className={`btn btn-sm ${globalOptIn ? 'btn-primary' : ''}`}
              disabled={savingOptIn}
              onClick={async () => {
                setSavingOptIn(true);
                try { await onToggleGlobalOptIn(!globalOptIn); } finally { setSavingOptIn(false); }
              }}
            >
              {savingOptIn ? 'Saving...' : globalOptIn ? 'Global Sharing: On' : 'Opt In This Workspace'}
            </button>
          )}
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: 10, marginBottom: 18 }}>
        {kpis.map((k) => (
          <div key={k.label} className="card" style={{ padding: '12px 14px' }}>
            <div style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--muted)' }}>{k.label}</div>
            <div style={{ fontFamily: 'var(--font-serif)', fontSize: 22, fontWeight: 600, marginTop: 4 }}>{k.value}</div>
            {k.sub && <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>{k.sub}</div>}
          </div>
        ))}
      </div>
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="studio-table">
          <thead>
            <tr>
              <th>Seat</th>
              <th>Vendor / Model</th>
              <th>Councils</th>
              <th>Blind Win</th>
              <th>P0/P1 Accept</th>
              <th>Solo Catches</th>
              <th>Citation Pass</th>
              <th>On-Time</th>
              <th>Median Latency</th>
              <th>Spend</th>
              <th>Rubric (1–10)</th>
            </tr>
          </thead>
          <tbody>
            {leaderboard.length === 0 ? (
              <tr>
                <td colSpan={11} style={{ color: 'var(--muted)', padding: 20 }}>No completed council runs recorded yet.</td>
              </tr>
            ) : (
              leaderboard.map((row) => {
                const hasRubricDims =
                  row.avgRubricAccuracy != null ||
                  row.avgRubricAlpha != null ||
                  row.avgRubricCritique != null ||
                  row.avgRubricDiscipline != null;
                return (
                  <tr key={`${row.seatId}-${row.modelId}`}>
                    <td style={{ fontWeight: 600 }}>{row.seatId}</td>
                    <td>
                      {row.vendor} · <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>{row.modelId}</code>
                    </td>
                    <td>{row.councilsParticipated}</td>
                    <td>{row.blindWinRate}%</td>
                    <td>{row.p0p1AcceptRate}% ({row.p0p1Accepted}/{row.p0p1Raised})</td>
                    <td>{row.soloCatches}</td>
                    <td>{row.citationPassRate !== null ? `${row.citationPassRate}%` : '—'}</td>
                    <td>{row.onTimeRate}%</td>
                    <td>{row.medianLatencyMs !== null ? `${Math.round(row.medianLatencyMs / 1000)}s` : '—'}</td>
                    <td>${row.totalCostUsd.toFixed(3)}</td>
                    <td>
                      {row.avgRubricOverall != null ? (
                        <div>
                          <div style={{ fontWeight: 600 }}>{row.avgRubricOverall.toFixed(1)}</div>
                          {(hasRubricDims || (row.rubricCount ?? 0) > 0) && (
                            <div style={{ fontSize: 11, color: 'var(--muted)', whiteSpace: 'nowrap', marginTop: 2 }}>
                              {hasRubricDims
                                ? `Acc ${fmtDim(row.avgRubricAccuracy)} · α ${fmtDim(row.avgRubricAlpha)} · Crit ${fmtDim(row.avgRubricCritique)} · Disc ${fmtDim(row.avgRubricDiscipline)}`
                                : null}
                              {row.rubricCount ? `${hasRubricDims ? ' ' : ''}(n=${row.rubricCount})` : ''}
                            </div>
                          )}
                        </div>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
