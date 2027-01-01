import React, { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Assignment, Contribution, Council, SeatConfig } from '@councilit/shared';
import { AlertTriangle, CheckCircle2, Clock, Eye, EyeOff, Lock, Star, Unlock } from 'lucide-react';
import { DesignArtifactFrame } from './DesignArtifactFrame';
import { getVendorTheme } from './vendorColors';

export type SeatTelemetryPhase =
  | 'thinking' | 'sealed' | 'submitted' | 'critiquing' | 'synthesizing' | 'revising' | 'timed_out' | 'idle';

export interface SeatTelemetry { phase: SeatTelemetryPhase; label: string; elapsedMs: number | null; }
export interface LiveStageNarration { headline: string; detail: string; progressLabel: string; }

const IN_FLIGHT = new Set<Council['status']>(['round1_blind', 'synthesizing', 'critiquing', 'revising']);
const LIVE_PHASES = new Set<SeatTelemetryPhase>(['thinking', 'critiquing', 'synthesizing', 'revising']);
const ACTIVE_META: Record<Assignment['phase'], { phase: SeatTelemetryPhase; label: string }> = {
  round1_blind: { phase: 'thinking', label: 'Thinking' },
  critiquing: { phase: 'critiquing', label: 'Critiquing' },
  synthesizing: { phase: 'synthesizing', label: 'Synthesizing' },
  revising: { phase: 'revising', label: 'Revising' },
};
const TIMER_STYLE = { fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontSize: 11 } as const;

const parseMs = (iso?: string | null): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

function latestAssignment(items: Assignment[]): Assignment | undefined {
  let best: Assignment | undefined;
  let bestMs = -Infinity;
  for (const item of items) {
    const ms = parseMs(item.createdAt) ?? -Infinity;
    if (!best || item.round > best.round || (item.round === best.round && ms >= bestMs)) {
      best = item;
      bestMs = ms;
    }
  }
  return best;
}

function completedElapsedMs(asgn: Assignment | undefined, contrib: Contribution | undefined, latencyMs?: number | null): number | null {
  const start = parseMs(asgn?.createdAt);
  const end = parseMs(asgn?.completedAt);
  if (start !== null && end !== null && end > start) return end - start;
  if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) return latencyMs;
  const contribMs = parseMs(contrib?.createdAt);
  return start !== null && contribMs !== null && contribMs >= start ? contribMs - start : start !== null && end !== null && end >= start ? end - start : null;
}

export function formatElapsedSeconds(totalSeconds: number): string {
  const clamped = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  return `${Math.floor(clamped / 60)}:${(clamped % 60).toString().padStart(2, '0')}`;
}

const formatSeatDuration = (elapsedMs: number, live: boolean) => {
  const secs = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  return live || secs >= 60 ? formatElapsedSeconds(secs) : `${secs}s`;
};

interface ChoreographyProps {
  council: Council;
  onUnseal: () => Promise<void>;
}

export function isParticipantSeatLocal(council: Council, seatId: string): boolean {
  if (seatId === council.chairSeatId) return false;
  const hadChairWork =
    council.drafts.some((d) => d.chairSeatId === seatId) ||
    council.assignments.some((a) => a.seatId === seatId && (a.phase === 'synthesizing' || a.phase === 'revising'));
  const hadParticipantWork = council.assignments.some(
    (a) => a.seatId === seatId && (a.phase === 'round1_blind' || a.phase === 'critiquing'),
  );
  return !(hadChairWork && !hadParticipantWork);
}

export function getSeatTelemetry(council: Council, seatId: string, nowMs: number): SeatTelemetry {
  const effectiveNow = council.paused ? (parseMs(council.pausedAt) ?? nowMs) : nowMs;
  const seatAsgns = council.assignments.filter((a) => a.seatId === seatId && a.briefRevision === council.briefRevision && a.status !== 'revoked');
  const phaseAsgns = IN_FLIGHT.has(council.status) ? seatAsgns.filter((a) => a.phase === council.status) : [];
  const asgn = latestAssignment(phaseAsgns.length > 0 ? phaseAsgns : seatAsgns);

  const contribs = council.contributions.filter((c) => c.seatId === seatId && !c.stale && c.briefRevision === council.briefRevision);
  const proposal = contribs.filter((c) => c.kind === 'proposal').at(-1);
  const critiques = contribs.filter((c) => c.kind === 'critique' || c.kind === 'sign_off');
  const critique = critiques.filter((c) => c.round === council.round).at(-1) ?? critiques.at(-1);
  const metric = council.seatMetrics?.[seatId];
  const metricMs = metric?.latencyMs ?? null;
  const proposalResult = (a?: Assignment): SeatTelemetry => {
    const elapsedMs = completedElapsedMs(a, proposal, metricMs);
    return proposal?.sealed ? { phase: 'sealed', label: 'Sealed ✓', elapsedMs } : { phase: 'submitted', label: 'Submitted', elapsedMs };
  };

  if (asgn) {
    const start = parseMs(asgn.createdAt);
    const liveMs = start !== null && Number.isFinite(effectiveNow) ? Math.max(0, effectiveNow - start) : null;
    if (asgn.status === 'timed_out') {
      const end = parseMs(asgn.completedAt) ?? parseMs(asgn.leaseExpiresAt);
      return { phase: 'timed_out', label: 'Timed out', elapsedMs: start !== null && end !== null && end >= start ? end - start : null };
    }
    if (asgn.status === 'completed') {
      if (asgn.phase === 'round1_blind') return proposalResult(asgn);
      return asgn.phase === 'critiquing'
        ? { phase: 'submitted', label: 'Reviewed ✓', elapsedMs: completedElapsedMs(asgn, critique, metricMs) }
        : { phase: 'submitted', label: 'Draft Ready', elapsedMs: completedElapsedMs(asgn, undefined, metricMs) };
    }
    if (asgn.phase === 'round1_blind' && proposal) return proposalResult(asgn);
    if (asgn.phase === 'critiquing' && critique?.assignmentId === asgn.id) {
      return { phase: 'submitted', label: 'Reviewed ✓', elapsedMs: completedElapsedMs(asgn, critique, metricMs) };
    }
    return { ...ACTIVE_META[asgn.phase], elapsedMs: liveMs };
  }

  const hadRevoked = council.assignments.some((a) => a.seatId === seatId && a.briefRevision === council.briefRevision && a.status === 'revoked');
  const fallbackStart = parseMs(council.updatedAt) ?? parseMs(council.createdAt);
  const fallbackMs = fallbackStart !== null && Number.isFinite(effectiveNow) ? Math.max(0, effectiveNow - fallbackStart) : null;
  if (council.status === 'round1_blind') {
    if (proposal) return proposalResult();
    if (metric?.timedOut) return { phase: 'timed_out', label: 'Timed out', elapsedMs: metricMs };
    if (!hadRevoked && isParticipantSeatLocal(council, seatId)) return { phase: 'thinking', label: 'Thinking', elapsedMs: fallbackMs };
  }
  if (council.status === 'critiquing') {
    if (critique) return { phase: 'submitted', label: 'Reviewed ✓', elapsedMs: completedElapsedMs(undefined, critique, metricMs) };
    if (metric?.timedOut) return { phase: 'timed_out', label: 'Timed out', elapsedMs: metricMs };
    if (!hadRevoked && isParticipantSeatLocal(council, seatId)) return { phase: 'critiquing', label: 'Critiquing', elapsedMs: fallbackMs };
  }
  if ((council.status === 'synthesizing' || council.status === 'revising') && seatId === council.chairSeatId) {
    return { ...ACTIVE_META[council.status], elapsedMs: fallbackMs };
  }
  if (proposal) return proposalResult();
  if (metric?.timedOut) return { phase: 'timed_out', label: 'Timed out', elapsedMs: metricMs };
  return { phase: 'idle', label: 'Idle', elapsedMs: null };
}

export function getLiveStageNarration(council: Council, displaySeats: Council['seats']): LiveStageNarration {
  const total = displaySeats.length;
  const seatIds = new Set(displaySeats.map((s) => s.seatId));
  const revDrafts = council.drafts.filter((d) => d.briefRevision === council.briefRevision);

  if (council.status === 'round1_blind') {
    const props = council.contributions.filter((c) => c.kind === 'proposal' && !c.stale && c.briefRevision === council.briefRevision && seatIds.has(c.seatId));
    const sealed = new Set(props.filter((c) => c.sealed).map((c) => c.seatId)).size;
    const submitted = new Set(props.map((c) => c.seatId)).size;
    return {
      headline: 'Models Thinking Independently',
      detail: 'Each AI model answers privately first so none of them anchor or bias the others.',
      progressLabel: submitted > sealed ? `${submitted} of ${total} models submitted` : `${sealed} of ${total} models sealed`,
    };
  }
  if (council.status === 'synthesizing') {
    return {
      headline: 'Combining Independent Perspectives',
      detail: 'Independent answers are in. Synthesizing them into a single recommendation.',
      progressLabel: `Synthesizing Draft v${(revDrafts.at(-1)?.version ?? 0) + 1}`,
    };
  }
  if (council.status === 'critiquing') {
    const draftVer = revDrafts.at(-1)?.version ?? Math.max(1, council.drafts.length);
    const critAsgns = council.assignments.filter((a) => a.phase === 'critiquing' && a.briefRevision === council.briefRevision && a.status !== 'revoked' && seatIds.has(a.seatId));
    const done = new Set([
      ...council.contributions.filter((c) => (c.kind === 'critique' || c.kind === 'sign_off') && !c.stale && c.briefRevision === council.briefRevision && c.round === council.round && seatIds.has(c.seatId)).map((c) => c.seatId),
      ...critAsgns.filter((a) => a.status === 'completed' && a.round === council.round).map((a) => a.seatId),
    ]);
    const active = new Set(critAsgns.filter((a) => (a.status === 'active' || a.status === 'pending') && !done.has(a.seatId)).map((a) => a.seatId)).size;
    const inFlight = active > 0 ? active : critAsgns.length === 0 ? Math.max(0, total - done.size) : 0;
    return {
      headline: 'Cross-Checking for Blind Spots',
      detail: 'Independent models are stress-testing the first draft to catch risks and disagreements.',
      progressLabel: inFlight > 0 ? `${inFlight} of ${total} peers critiquing Draft v${draftVer}` : `${done.size} of ${total} peers reviewed Draft v${draftVer}`,
    };
  }
  if (council.status === 'revising') {
    return {
      headline: 'Revising with Peer Feedback',
      detail: 'The Chair is addressing peer critiques and updating the recommendation.',
      progressLabel: `Chair revising Draft v${(revDrafts.at(-1)?.version ?? council.drafts.length) + 1}`,
    };
  }
  return { headline: 'Preparing Council Deliberation', detail: 'Setting up independent seats for deliberation.', progressLabel: `${total} seats ready` };
}

function SeatTelemetryCard({ seat, telemetry, isChair }: { seat: SeatConfig; telemetry: SeatTelemetry; isChair?: boolean }) {
  const theme = getVendorTheme(seat.vendor);
  const isLive = LIVE_PHASES.has(telemetry.phase);
  const isDone = telemetry.phase === 'sealed' || telemetry.phase === 'submitted';

  return (
    <div className="seat-card">
      <div className="seat-card-bar" style={{ background: theme.colorVar }} />
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <strong style={{ fontSize: 13.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{seat.displayName}</strong>
          {isChair && <span className="pill pill-accent" style={{ fontSize: 10, padding: '1px 6px' }}>Chair</span>}
        </div>
        <span className={`pill ${isDone ? 'pill-ok' : telemetry.phase === 'timed_out' ? 'pill-danger' : ''}`} style={{ fontSize: 11 }}>
          {telemetry.phase === 'sealed' ? <Lock size={10} /> : isDone ? <CheckCircle2 size={10} /> : telemetry.phase === 'timed_out' ? <AlertTriangle size={10} /> : isLive ? <span className="seat-pulse" style={{ background: theme.colorVar }} /> : null}
          {telemetry.label}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <span className="pill" style={{ background: theme.softBg, color: theme.colorVar, borderColor: 'transparent', fontSize: 10.5, padding: '2px 7px' }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: theme.dotColor }} /> {theme.label}
        </span>
        {telemetry.elapsedMs !== null && (
          <span className="pill" style={TIMER_STYLE} aria-label={`${seat.displayName} elapsed time`}>
            <Clock size={10} /> {formatSeatDuration(telemetry.elapsedMs, isLive)}
          </span>
        )}
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--muted)', fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {seat.vendor} · {seat.modelId}
      </div>
    </div>
  );
}

export function BlindChoreography({ council, onUnseal }: ChoreographyProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const shouldTick = IN_FLIGHT.has(council.status) && !council.paused;

  useEffect(() => {
    if (!shouldTick) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [shouldTick]);

  const proposers = council.seats.filter((s) => isParticipantSeatLocal(council, s.seatId));
  const displaySeats = proposers.length > 0 ? proposers : council.seats;
  const chairSeat = council.seats.find((s) => s.seatId === council.chairSeatId);
  const showChair = (council.status === 'synthesizing' || council.status === 'revising') && chairSeat && !displaySeats.some((s) => s.seatId === chairSeat.seatId);
  const sealedCount = council.contributions.filter((c) => c.kind === 'proposal' && !c.stale && c.briefRevision === council.briefRevision && c.sealed).length;
  const narration = getLiveStageNarration(council, displaySeats);

  return (
    <div className="card" style={{ marginBottom: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ fontFamily: 'var(--font-serif)', fontSize: 18, fontWeight: 600 }}>{narration.headline}</div>
            <span className="pill" style={{ fontSize: 11 }}>{narration.progressLabel}</span>
            {council.paused && <span className="pill pill-warn" style={{ fontSize: 11 }}>Paused</span>}
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>{narration.detail}</div>
        </div>
        {council.status === 'round1_blind' && (
          <button type="button" className="btn btn-sm" onClick={() => void onUnseal()}>
            <Unlock size={13} />
            Unseal Now ({sealedCount} sealed)
          </button>
        )}
      </div>

      <div className="seat-grid">
        {showChair && chairSeat && (
          <SeatTelemetryCard key={chairSeat.seatId} seat={chairSeat} telemetry={getSeatTelemetry(council, chairSeat.seatId, nowMs)} isChair />
        )}
        {displaySeats.map((seat) => (
          <SeatTelemetryCard key={seat.seatId} seat={seat} telemetry={getSeatTelemetry(council, seat.seatId, nowMs)} isChair={seat.seatId === council.chairSeatId} />
        ))}
      </div>
    </div>
  );
}

interface ProposalsProps {
  council: Council;
  imageUris: Map<string, string>;
  ownerKey: string;
  currentUserId?: string;
  onBlindVote: (seatId: string) => Promise<void>;
}

export function BlindProposalsView({ council, imageUris, ownerKey, currentUserId, onBlindVote }: ProposalsProps) {
  const [revealState, setRevealState] = useState({ councilId: council.id, reveal: false });
  const reveal = revealState.councilId === council.id ? revealState.reveal : false;
  const proposals = council.contributions.filter((c) => c.kind === 'proposal' && !c.stale);
  const blindVotes = council.evaluations.filter((e) => e.evaluatorType === 'owner_blind_vote' && e.blindWinner);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <div style={{ fontFamily: 'var(--font-serif)', fontSize: 19, fontWeight: 600 }}>Independent Round 1 Proposals</div>
          <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
            Star the strongest independent reasoning before revealing model identities to build unbiased win-rate data.
          </div>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => setRevealState({ councilId: council.id, reveal: !reveal })}>
          {reveal ? <EyeOff size={13} /> : <Eye size={13} />}
          {reveal ? 'Blind Mode (Hide Identities)' : 'Reveal Identities'}
        </button>
      </div>

      {proposals.length === 0 ? (
        <div className="card" style={{ color: 'var(--muted)' }}>No Round 1 proposals submitted yet.</div>
      ) : (
        proposals.map((c) => {
          const voters = blindVotes.filter((e) => e.seatId === c.seatId);
          const isWinner = currentUserId
            ? voters.some((v) => (v.evaluatorId ?? 'owner') === currentUserId)
            : voters.length > 0;
          const isRevealed = reveal && !c.sealed;
          const isRelayed = c.provenance === 'relayed_by_orchestrator';
          const vendorTheme = isRevealed && !isRelayed ? getVendorTheme(c.vendor) : null;
          const color = vendorTheme ? vendorTheme.colorVar : 'var(--border-strong)';
          return (
            <article key={c.id} className={c.sealed ? 'card' : 'card unseal-reveal'} style={{ borderTop: `3px solid ${color}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 15 }}>
                      {isRevealed
                        ? `${c.seatId} · ${c.vendor} (${c.modelId})`
                        : isRelayed
                          ? 'External Proposal (Relayed)'
                          : council.anonMap[c.seatId] ?? 'Anonymous Proposal'}
                    </strong>
                    {vendorTheme && (
                      <span className="pill" style={{ background: vendorTheme.softBg, color: vendorTheme.colorVar, borderColor: 'transparent', fontSize: 11 }}>
                        <span style={{ width: 6, height: 6, borderRadius: '50%', background: vendorTheme.dotColor }} />
                        {vendorTheme.label}
                      </span>
                    )}
                    {!c.sealed && isRelayed && (
                      <span className="pill" style={{ fontSize: 11, background: 'var(--warn-bg)', color: 'var(--warn)' }}>
                        Relayed · Non-Quorum{isRevealed && c.externalMetadata?.claimedParticipant ? ` (${c.externalMetadata.claimedParticipant})` : ''}
                      </span>
                    )}
                    {!c.sealed && !isRelayed && c.vendorVerified === false && (
                      <span className="pill" style={{ fontSize: 11, background: 'var(--warn-bg)', color: 'var(--warn)' }}>
                        Unverified · Non-Quorum
                      </span>
                    )}
                    {voters.length > 0 && (
                      <span className="pill pill-accent" style={{ fontSize: 11 }}>
                        Voted by {voters.map((v) => v.evaluatorName || v.evaluatorId || 'Owner').join(', ')}
                      </span>
                    )}
                  </div>
                  {!c.sealed && <div style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 2 }}>{c.summary}</div>}
                </div>
                {!isRelayed && (
                  <button
                    type="button"
                    disabled={c.sealed}
                    className={`btn btn-sm ${isWinner ? 'btn-primary' : ''}`}
                    onClick={() => void onBlindVote(c.seatId)}
                  >
                    <Star size={13} />
                    {c.sealed ? 'Sealed' : isWinner ? 'Starred Best' : 'Star Best Proposal'}
                  </button>
                )}
              </div>
              {c.sealed ? (
                <div className="card-subtle" style={{ fontSize: 13, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Lock size={14} />
                  Sealed until Blind Round 1 completes ({c.contentHash}).
                </div>
              ) : (
                <>
                  <div className="prose">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{c.body}</ReactMarkdown>
                  </div>
                  {c.artifactHtml && (
                    <div style={{ marginTop: 14 }}>
                      <DesignArtifactFrame
                        council={council}
                        artifactHtml={c.artifactHtml}
                        label={isRevealed ? `${c.seatId} (${c.modelId})` : council.anonMap[c.seatId] ?? 'Anonymous Prototype'}
                        seatId={c.seatId}
                        exportQuery={isRevealed ? `?proposalId=${encodeURIComponent(c.id)}` : undefined}
                        imageUris={imageUris}
                        ownerKey={ownerKey}
                      />
                    </div>
                  )}
                </>
              )}
            </article>
          );
        })
      )}
    </div>
  );
}
