import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Contribution, Council } from '@councilit/shared';
import { Columns2, Eye, EyeOff, Lock, Star } from 'lucide-react';
import { getVendorTheme } from './vendorColors';

export interface ProposalCompareProps {
  council: Council;
  currentUserId?: string;
  onBlindVote?: (seatId: string) => Promise<void>;
  defaultBlindMode?: boolean;
}

const MAX_SELECTED = 4;
const MONO = { fontFamily: 'var(--font-mono)', fontSize: 11 } as const;
const isRelayed = (p: Contribution) => p.provenance === 'relayed_by_orchestrator';

export function ProposalCompare({ council, currentUserId, onBlindVote, defaultBlindMode = true }: ProposalCompareProps) {
  const proposals = council.contributions.filter((c) => c.kind === 'proposal' && !c.stale && c.round === 1);
  const anySealed = proposals.some((p) => p.sealed);
  const [blindState, setBlindState] = useState({ councilId: council.id, blind: defaultBlindMode });
  const [selection, setSelection] = useState<{ councilId: string; ids: string[] } | null>(null);
  const [votingId, setVotingId] = useState<string | null>(null);

  const blindMode = blindState.councilId === council.id ? blindState.blind : defaultBlindMode;
  const userIds = selection?.councilId === council.id ? selection.ids.filter((id) => proposals.some((p) => p.id === id)) : [];
  const activeIds = userIds.length > 0 ? userIds : proposals.slice(0, MAX_SELECTED).map((p) => p.id);
  const compared = proposals.filter((p) => activeIds.includes(p.id));
  const blindVotes = council.evaluations.filter((e) => e.evaluatorType === 'owner_blind_vote' && e.blindWinner);
  const minSelected = Math.min(2, proposals.length);

  const anonLabel = (p: Contribution) => (isRelayed(p) ? 'External Proposal (Relayed)' : council.anonMap[p.seatId] ?? 'Proposal');
  const revealedLabel = (p: Contribution) =>
    isRelayed(p)
      ? p.externalMetadata?.claimedParticipant ?? 'External Proposal (Relayed)'
      : council.seats.find((s) => s.seatId === p.seatId)?.displayName ?? p.seatId;

  const toggleProposal = (id: string) => {
    const next = activeIds.includes(id)
      ? (activeIds.length > minSelected ? activeIds.filter((item) => item !== id) : activeIds)
      : (activeIds.length < MAX_SELECTED ? [...activeIds, id] : activeIds);
    setSelection({ councilId: council.id, ids: next });
  };

  if (proposals.length === 0) return <div className="card" style={{ color: 'var(--muted)' }}>No Round 1 proposals submitted yet to compare.</div>;

  return (
    <section aria-label="Side-by-side proposal comparison" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontFamily: 'var(--font-serif)', fontSize: 19, fontWeight: 600 }}>
            <Columns2 size={17} /> Compare Round 1 Proposals
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>Select 2 to 4 independent proposals side by side. Vote blind before revealing model identities.</div>
        </div>
        <button type="button" className="btn btn-sm" disabled={anySealed} aria-pressed={!anySealed && !blindMode} onClick={() => setBlindState({ councilId: council.id, blind: !blindMode })}>
          {anySealed ? <Lock size={13} /> : blindMode ? <Eye size={13} /> : <EyeOff size={13} />}
          {anySealed ? 'Sealed (Blind Locked)' : blindMode ? 'Reveal Identities' : 'Blind Mode'}
        </button>
      </div>

      {proposals.length > 1 && (
        <div role="group" aria-label="Proposals to compare" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          {proposals.map((p) => {
            const isSelected = activeIds.includes(p.id);
            const isRevealed = !p.sealed && !blindMode;
            const theme = isRevealed && !isRelayed(p) ? getVendorTheme(p.vendor) : null;
            return (
              <button key={p.id} type="button" className={`btn btn-sm ${isSelected ? 'btn-primary' : ''}`} aria-pressed={isSelected} disabled={!isSelected && activeIds.length >= MAX_SELECTED} onClick={() => toggleProposal(p.id)}>
                {theme && <span style={{ width: 7, height: 7, borderRadius: '50%', background: theme.dotColor, display: 'inline-block' }} />}
                {isRevealed ? (theme ? `${revealedLabel(p)} · ${theme.label}` : revealedLabel(p)) : anonLabel(p)}
              </button>
            );
          })}
          <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Showing {compared.length} of {proposals.length}</span>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14, alignItems: 'start' }}>
        {compared.map((p) => {
          const isRevealed = !p.sealed && !blindMode;
          const relayed = isRelayed(p);
          const theme = isRevealed && !relayed ? getVendorTheme(p.vendor) : null;
          const voters = blindVotes.filter((e) => e.seatId === p.seatId);
          const isStarred = currentUserId ? voters.some((v) => (v.evaluatorId ?? 'owner') === currentUserId) : voters.length > 0;
          const canVote = Boolean(onBlindVote) && !p.sealed && !relayed;

          return (
            <article key={p.id} className="card" style={{ borderTop: `3px solid ${theme ? theme.colorVar : 'var(--border-strong)'}`, display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 14.5 }}>{isRevealed ? revealedLabel(p) : anonLabel(p)}</strong>
                    {theme && <span className="pill" style={{ background: theme.softBg, color: theme.colorVar, borderColor: 'transparent', fontSize: 11 }}><span style={{ width: 6, height: 6, borderRadius: '50%', background: theme.dotColor }} /> {theme.label}</span>}
                    {!p.sealed && relayed && <span className="pill pill-warn" style={{ fontSize: 11 }}>Relayed · Non-Quorum</span>}
                    {!p.sealed && !relayed && p.vendorVerified === false && <span className="pill pill-warn" style={{ fontSize: 11 }}>Unverified · Non-Quorum</span>}
                    {p.sealed && <span className="pill" style={{ fontSize: 11 }}><Lock size={10} /> Sealed</span>}
                    {voters.length > 0 && !p.sealed && !relayed && <span className="pill pill-accent" style={{ fontSize: 11 }}>{voters.length} vote{voters.length === 1 ? '' : 's'}</span>}
                  </div>
                  {isRevealed && <code style={{ ...MONO, color: 'var(--muted)' }}>{relayed ? (p.externalMetadata?.claimedModel ?? p.externalMetadata?.sourceOrchestrator ?? 'relayed') : p.modelId}</code>}
                </div>
                {onBlindVote && !relayed && (
                  <button type="button" disabled={!canVote || votingId === p.id} className={`btn btn-sm ${isStarred && !p.sealed ? 'btn-primary' : ''}`} onClick={async () => { if (!canVote || !onBlindVote) return; setVotingId(p.id); try { await onBlindVote(p.seatId); } finally { setVotingId(null); } }}>
                    <Star size={12} /> {p.sealed ? 'Sealed' : isStarred ? 'Starred Best' : 'Star Best Proposal'}
                  </button>
                )}
              </div>
              {p.sealed ? (
                <div className="card-subtle" style={{ fontSize: 12.5, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Lock size={14} /> <span>Sealed until Round 1 completes. Hash: <code style={MONO}>{p.contentHash}</code></span>
                </div>
              ) : (
                <>
                  {p.summary && <div className="card-subtle" style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>{p.summary}</div>}
                  <div className="prose" style={{ fontSize: 14 }}><ReactMarkdown remarkPlugins={[remarkGfm]}>{p.body}</ReactMarkdown></div>
                  <div style={{ paddingTop: 8, borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--muted)' }}>
                    <span>Content hash</span> <code style={MONO}>{p.contentHash}</code>
                  </div>
                </>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
