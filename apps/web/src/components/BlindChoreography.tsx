import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Council } from '@councilit/shared';
import { CheckCircle2, Eye, EyeOff, Lock, Star, Unlock } from 'lucide-react';
import { DesignArtifactFrame } from './DesignArtifactFrame';

function vendorColor(vendor: string): string {
  const v = vendor.toLowerCase();
  if (v.includes('anthropic') || v.includes('claude')) return 'var(--vendor-anthropic)';
  if (v.includes('openai') || v.includes('gpt') || v.includes('codex')) return 'var(--vendor-openai)';
  if (v.includes('google') || v.includes('gemini') || v.includes('antigravity')) return 'var(--vendor-google)';
  if (v.includes('xai') || v.includes('grok')) return 'var(--vendor-xai)';
  if (v.includes('cognition') || v.includes('devin')) return 'var(--vendor-cognition)';
  return 'var(--muted)';
}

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

export function BlindChoreography({ council, onUnseal }: ChoreographyProps) {
  const proposers = council.seats.filter((s) => isParticipantSeatLocal(council, s.seatId));
  const displaySeats = proposers.length > 0 ? proposers : council.seats;
  const sealedContribs = council.contributions.filter(
    (c) => c.kind === 'proposal' && !c.stale && c.briefRevision === council.briefRevision,
  );
  const sealedCount = sealedContribs.filter((c) => c.sealed).length;
  const isBlind = council.status === 'round1_blind';

  return (
    <div className="card" style={{ marginBottom: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
        <div>
          <div style={{ fontFamily: 'var(--font-serif)', fontSize: 18, fontWeight: 600 }}>
            {isBlind
              ? 'Models Thinking Independently'
              : council.status === 'synthesizing'
                ? 'Combining Independent Perspectives'
                : 'Cross-Checking for Blind Spots'}
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>
            {isBlind
              ? 'Each AI model answers privately first so none of them anchor or bias the others.'
              : council.status === 'synthesizing'
                ? 'Independent answers are in. Synthesizing them into a single recommendation.'
                : 'Independent models are stress-testing the first draft to catch risks and disagreements.'}
          </div>
        </div>
        {isBlind && (
          <button type="button" className="btn btn-sm" onClick={() => void onUnseal()}>
            <Unlock size={13} />
            Unseal Now ({sealedCount} sealed)
          </button>
        )}
      </div>

      <div className="seat-grid">
        {displaySeats.map((seat) => {
          const submitted = sealedContribs.find((c) => c.seatId === seat.seatId);
          const color = vendorColor(seat.vendor);
          return (
            <div key={seat.seatId} className="seat-card">
              <div className="seat-card-bar" style={{ background: color }} />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <strong style={{ fontSize: 13.5 }}>{seat.displayName}</strong>
                {submitted ? (
                  <span className="pill pill-ok" style={{ fontSize: 11 }}>
                    {submitted.sealed ? <Lock size={10} /> : <CheckCircle2 size={10} />}
                    {submitted.sealed ? 'Sealed ✓' : 'Submitted'}
                  </span>
                ) : (
                  <span className="pill" style={{ fontSize: 11 }}>
                    <span className="seat-pulse" style={{ background: color }} />
                    Thinking
                  </span>
                )}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--muted)', fontFamily: 'var(--font-mono)' }}>
                {seat.vendor} · {seat.modelId}
              </div>
            </div>
          );
        })}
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
  const [reveal, setReveal] = useState(false);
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
        <button type="button" className="btn btn-sm" onClick={() => setReveal((v) => !v)}>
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
          const color = reveal ? vendorColor(c.vendor) : 'var(--border-strong)';
          return (
            <article key={c.id} className="card" style={{ borderTop: `3px solid ${color}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 15 }}>
                      {reveal && !c.sealed
                        ? `${c.seatId} · ${c.vendor} (${c.modelId})`
                        : c.provenance === 'relayed_by_orchestrator'
                          ? 'External Proposal (Relayed)'
                          : council.anonMap[c.seatId] ?? 'Anonymous Proposal'}
                    </strong>
                    {!c.sealed && c.provenance === 'relayed_by_orchestrator' && (
                      <span className="pill" style={{ fontSize: 11, background: 'var(--warn-bg)', color: 'var(--warn)' }}>
                        Relayed · Non-Quorum{reveal && c.externalMetadata?.claimedParticipant ? ` (${c.externalMetadata.claimedParticipant})` : ''}
                      </span>
                    )}
                    {!c.sealed && c.provenance !== 'relayed_by_orchestrator' && c.vendorVerified === false && (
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
                {c.provenance !== 'relayed_by_orchestrator' && (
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
                        label={reveal ? `${c.seatId} (${c.modelId})` : council.anonMap[c.seatId] ?? 'Anonymous Prototype'}
                        seatId={c.seatId}
                        exportQuery={reveal ? `?proposalId=${encodeURIComponent(c.id)}` : undefined}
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
