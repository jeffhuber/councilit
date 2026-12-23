import React, { useMemo } from 'react';
import type { Council } from '@councilit/shared';
import { CheckCircle2, Coins, FileCheck2, Lock, ShieldCheck } from 'lucide-react';

interface LedgerEvent {
  id: string;
  at: string;
  order: number;
  badge: string;
  tone: '' | 'pill-ok' | 'pill-warn' | 'pill-danger' | 'pill-accent';
  title: string;
  actor?: string;
  detail?: string;
  hash?: string;
  okCard?: boolean;
}

const formatTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

const dataClassLabel = (dc: Council['dataClass']) =>
  dc === 'confidential' ? 'Confidential (No Web Search)' : dc === 'public' ? 'Public' : 'Personal (Non-Sensitive)';

const isInternalTrace = (d: string) =>
  d.startsWith('hosted_claim:') || d.startsWith('hosted_release:') || d.startsWith('hosted_pause_release:');

export function DecisionLedger({ council }: { council: Council }) {
  const spent = council.spentUsd ?? 0;
  const cap = council.budgetCapUsd ?? (council.allowPaidCloudSeats ? 10 : 0);
  const subOnly = !council.allowPaidCloudSeats && spent === 0 && cap === 0;
  const spendPct = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 0;

  const events = useMemo<LedgerEvent[]>(() => {
    const list: LedgerEvent[] = [{
      id: `created-${council.id}`, at: council.createdAt, order: 0, badge: 'Council Created', tone: '',
      actor: `${council.workspaceId} · ${council.deliberationDepth ?? 'quick'}`, title: council.title,
      detail: [
        `Data class: ${dataClassLabel(council.dataClass)}`,
        `Budget: ${subOnly ? '$0.00 subscription' : `$${cap.toFixed(2)} cap`}`,
      ].join(' · '),
    }];

    const hasSealed = council.status === 'round1_blind' || council.contributions.some((c) => c.sealed);
    const sealedFindingIds = new Set<string>();
    for (const c of council.contributions) {
      if (c.sealed) {
        for (const f of c.findings ?? []) sealedFindingIds.add(f.id);
      }
      const isSteer = c.kind === 'owner_steer';
      const isProp = c.kind === 'proposal';
      list.push({
        id: `contrib-${c.id}`, at: c.createdAt, order: 1,
        badge: isSteer ? 'Owner Steer' : isProp ? `${c.sealed ? 'Sealed ' : ''}Proposal · R${c.round}` : `${c.sealed ? 'Sealed ' : ''}${c.kind.replace('_', ' ')} · R${c.round}`,
        tone: isSteer ? 'pill-accent' : c.kind === 'sign_off' ? 'pill-ok' : c.stale ? 'pill-warn' : '',
        actor: isSteer ? 'Owner' : c.sealed ? 'Sealed seat' : `${c.seatId} · ${c.modelId}`,
        title: c.sealed ? 'Blind sealed submission (hidden until unseal)' : c.summary,
        detail: c.sealed ? undefined : c.stale ? `Stale (${c.staleReason ?? 'superseded'})` : isSteer && c.body && c.body !== c.summary ? c.body.slice(0, 240) : undefined,
        hash: c.sealed ? undefined : c.draftHash ?? c.contentHash,
      });
    }

    if (!hasSealed) {
      for (const f of council.findings) {
        if (sealedFindingIds.has(f.id)) continue;
        list.push({
          id: `finding-${f.id}`, at: f.createdAt, order: 2, badge: `${f.severity} Critique · ${f.status}`,
          tone: f.status === 'accepted' ? 'pill-ok' : f.severity === 'P0' ? 'pill-danger' : f.severity === 'P1' ? 'pill-warn' : '',
          actor: `${f.seatId} · ${f.modelId}`, title: f.summary,
          detail: f.dispositionReason ? `Disposition: ${f.dispositionReason}` : f.evidence.slice(0, 220),
        });
      }
    }

    for (const d of council.drafts) {
      const acc = d.dispositions.filter((x) => x.decision === 'accepted').length;
      const rej = d.dispositions.filter((x) => x.decision === 'rejected').length;
      list.push({
        id: `draft-${d.version}-${d.draftHash}`, at: d.createdAt, order: 3, badge: `Chair Draft v${d.version}`,
        tone: 'pill-accent', actor: `Chair · ${d.chairSeatId}`,
        title: d.versionNote || `Synthesis Draft v${d.version} (Brief Rev ${d.briefRevision})`,
        detail: d.dispositions.length > 0 ? `Dispositions: ${acc} accepted, ${rej} rejected.` : undefined,
        hash: d.draftHash,
      });
    }

    if (!hasSealed) {
      for (const t of council.handoffTrace) {
        if (isInternalTrace(t.detail)) continue;
        list.push({
          id: `trace-${t.id}`, at: t.createdAt, order: 4, badge: `R${t.round} · ${t.stage}`,
          tone: t.stage === 'timed_out' ? 'pill-warn' : '', actor: t.seatId, title: t.detail,
        });
      }
    }

    if (council.accepted) {
      list.push({
        id: `accepted-${council.accepted.draftHash}`, at: council.accepted.acceptedAt, order: 5,
        badge: 'Accepted (Cryptographic)', tone: 'pill-ok', actor: `Owner · ${council.accepted.ownerId}`,
        title: `Accepted Draft v${council.accepted.draftVersion}`,
        detail: `Scope: ${council.accepted.scopeNote} — approves this exact draft text only; does not authorize external actions.`,
        hash: council.accepted.draftHash, okCard: true,
      });
    }

    return list.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) || a.order - b.order);
  }, [council, cap, subOnly]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div>
        <div style={{ fontFamily: 'var(--font-serif)', fontSize: 19, fontWeight: 600 }}>Decision Ledger</div>
        <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
          Chronological audit trail of constraints, blind proposals, Chair draft hashes, peer critiques, and human acceptance.
        </div>
      </div>

      <div className="card-subtle" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className={`pill ${council.dataClass === 'confidential' ? 'pill-ok' : ''}`}>
            {council.dataClass === 'confidential' ? <Lock size={11} /> : <ShieldCheck size={11} />}
            {dataClassLabel(council.dataClass)}
          </span>
          <span className="pill">Brief Rev {council.briefRevision}</span>
          {council.accepted && <span className="pill pill-ok"><FileCheck2 size={11} /> Accepted v{council.accepted.draftVersion}</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
          <Coins size={13} style={{ color: 'var(--muted)' }} />
          <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 500 }}>
            {subOnly ? '$0.00 subscription' : `$${spent.toFixed(2)} / $${cap.toFixed(2)} cap`}
          </span>
          {!subOnly && cap > 0 && (
            <div style={{ width: 64, height: 5, borderRadius: 99, background: 'var(--surface-muted)', overflow: 'hidden' }}>
              <div style={{ height: '100%', width: `${spendPct}%`, background: spendPct > 80 ? 'var(--warn)' : 'var(--ok)' }} />
            </div>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, borderLeft: '2px solid var(--border)', paddingLeft: 14, marginLeft: 6 }}>
        {events.map((ev) => (
          <div key={ev.id} className="card" style={{ padding: '12px 14px', ...(ev.okCard ? { borderColor: 'var(--ok)', background: 'var(--ok-bg)' } : {}) }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className={`pill ${ev.tone}`}>{ev.okCard && <CheckCircle2 size={11} />}{ev.badge}</span>
                {ev.actor && <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-secondary)' }}>{ev.actor}</span>}
              </div>
              <time style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--muted)' }}>{formatTime(ev.at)}</time>
            </div>
            <div style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--ink)' }}>{ev.title}</div>
            {ev.detail && <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginTop: 4 }}>{ev.detail}</div>}
            {ev.hash && <div style={{ marginTop: 6 }}><code style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--muted)' }}>{ev.hash}</code></div>}
          </div>
        ))}
      </div>
    </div>
  );
}
