import type { Council } from '@councilit/shared';
import type { BetaInviteRecord, UserQuotaRecord } from './store-types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const REPEAT_14D_TARGET_PCT = 30;
const REPEAT_14D_MIN_ELIGIBLE = 5;
const IN_PROGRESS = new Set(['briefed', 'round1_blind', 'synthesizing', 'critiquing', 'revising', 'ready_to_accept']);

export interface BetaFunnelInput {
  invites: BetaInviteRecord[];
  quotas: UserQuotaRecord[];
  councils: Council[];
  globalHostedSpendLast24hUsd: number;
  adminEmails?: Iterable<string>;
  nowMs?: number;
}

export interface BetaFunnelRepeatWindow {
  windowDays: number; eligibleUsers: number; immatureUsers: number;
  startedSecond: number; completedSecond: number; completionRatePct: number | null;
}

export interface BetaFunnelRepeat14d extends BetaFunnelRepeatWindow {
  windowDays: 14; targetPct: 30; status: 'inconclusive' | 'on_track' | 'below_target';
}

export interface BetaFunnelDecisionImpact {
  totalRated: number;
  changed: number;
  refined: number;
  confirmed: number;
  noImpact: number;
  influencedRatePct: number | null;
}

export interface BetaFunnelExternal {
  invitesCreated: number; activeInvites: number; inviteRedemptions: number;
  signedInUsers: number; startedFirstCouncil: number; deliveredFirstDraft: number; acceptedFirstCouncil: number;
  activationRatePct: number | null;
  outcomes: { totalCouncils: number; accepted: number; needsPreference: number; needsEvidence: number; degraded: number; inProgress: number };
  decisionImpact: BetaFunnelDecisionImpact;
  repeat7d: BetaFunnelRepeatWindow;
  repeat14d: BetaFunnelRepeat14d;
  spend: { totalExternalSpendUsd: number; totalExternalCreditCapUsd: number; avgSpendPerActivatedUserUsd: number | null; globalHostedSpendLast24hUsd: number };
}

export interface BetaFunnelSnapshot {
  external: BetaFunnelExternal;
  internal: { workspaces: number; totalCouncils: number; acceptedCouncils: number };
}

const parseIsoMs = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};
const roundPct = (num: number, den: number): number | null => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);
const roundUsd = (val: number): number => Number(val.toFixed(4));
const safeNonNeg = (val: number): number => (Number.isFinite(val) && val > 0 ? val : 0);

function getCouncilFirstDraftAtMs(council: Council): number | null {
  if (!Array.isArray(council.drafts) || council.drafts.length === 0) return null;
  let earliest: number | null = null;
  for (const d of council.drafts) {
    const t = parseIsoMs(d.createdAt);
    if (t !== null && (earliest === null || t < earliest)) earliest = t;
  }
  return earliest ?? parseIsoMs(council.updatedAt) ?? parseIsoMs(council.createdAt);
}

interface ActivatedUser {
  firstCouncilId: string; firstDraftAtMs: number | null;
  councils: Council[]; draftedCouncils: Array<{ id: string; draftAtMs: number }>;
}

function computeRepeatWindow(users: ActivatedUser[], windowDays: number, nowMs: number): BetaFunnelRepeatWindow {
  const windowMs = windowDays * DAY_MS;
  let eligibleUsers = 0, immatureUsers = 0, startedSecond = 0, completedSecond = 0;
  for (const u of users) {
    if (u.firstDraftAtMs === null || nowMs - u.firstDraftAtMs < windowMs) {
      immatureUsers += 1;
      continue;
    }
    eligibleUsers += 1;
    const cutoffMs = u.firstDraftAtMs + windowMs;
    const completed = u.draftedCouncils.length >= 2 && u.draftedCouncils[1].draftAtMs <= cutoffMs;
    const started = completed || u.councils.some((c) => {
      if (c.id === u.firstCouncilId) return false;
      const createdMs = parseIsoMs(c.createdAt);
      return createdMs !== null && createdMs >= u.firstDraftAtMs! && createdMs <= cutoffMs;
    });
    if (started) startedSecond += 1;
    if (completed) completedSecond += 1;
  }
  return { windowDays, eligibleUsers, immatureUsers, startedSecond, completedSecond, completionRatePct: roundPct(completedSecond, eligibleUsers) };
}

export function computeBetaFunnel(input: BetaFunnelInput): BetaFunnelSnapshot {
  const nowMs = Number.isFinite(input.nowMs) ? (input.nowMs as number) : Date.now();
  const adminSet = new Set(Array.from(input.adminEmails ?? [], (e) => e.trim().toLowerCase()).filter(Boolean));

  let activeInvites = 0, inviteRedemptions = 0;
  for (const inv of input.invites) {
    inviteRedemptions += safeNonNeg(inv.usedCount);
    const expMs = inv.expiresAt ? parseIsoMs(inv.expiresAt) : null;
    if (!inv.revokedAt && (!inv.expiresAt || (expMs !== null && expMs > nowMs)) && inv.usedCount < inv.maxUses) activeInvites += 1;
  }

  const externalQuotas = input.quotas.filter((q) => Boolean(q.workspaceId) && !adminSet.has(q.email.trim().toLowerCase()));
  const externalWsIds = new Set(externalQuotas.map((q) => q.workspaceId as string));
  let totalExternalSpendRaw = 0, totalExternalCapRaw = 0;
  for (const q of externalQuotas) {
    totalExternalSpendRaw += safeNonNeg(q.spendUsd);
    totalExternalCapRaw += safeNonNeg(q.creditCapUsd);
  }

  const externalByWs = new Map<string, Council[]>();
  const outcomes = { totalCouncils: 0, accepted: 0, needsPreference: 0, needsEvidence: 0, degraded: 0, inProgress: 0 };
  const impactCounts = { totalRated: 0, changed: 0, refined: 0, confirmed: 0, noImpact: 0 };
  const internalWs = new Set<string>();
  let internalTotal = 0, internalAccepted = 0;

  for (const c of input.councils) {
    if (externalWsIds.has(c.workspaceId)) {
      const list = externalByWs.get(c.workspaceId) ?? [];
      list.push(c);
      externalByWs.set(c.workspaceId, list);
      outcomes.totalCouncils += 1;
      if (c.status === 'accepted') outcomes.accepted += 1;
      else if (c.status === 'needs_preference') outcomes.needsPreference += 1;
      else if (c.status === 'needs_evidence') outcomes.needsEvidence += 1;
      else if (c.status === 'degraded') outcomes.degraded += 1;
      else if (IN_PROGRESS.has(c.status)) outcomes.inProgress += 1;
      const imp = c.decisionImpact?.impact;
      if (imp === 'changed') { impactCounts.changed += 1; impactCounts.totalRated += 1; }
      else if (imp === 'refined') { impactCounts.refined += 1; impactCounts.totalRated += 1; }
      else if (imp === 'confirmed') { impactCounts.confirmed += 1; impactCounts.totalRated += 1; }
      else if (imp === 'no_impact') { impactCounts.noImpact += 1; impactCounts.totalRated += 1; }
    } else {
      internalWs.add(c.workspaceId);
      internalTotal += 1;
      if (c.status === 'accepted') internalAccepted += 1;
    }
  }

  let startedFirstCouncil = 0, deliveredFirstDraft = 0, acceptedFirstCouncil = 0;
  const activated: ActivatedUser[] = [];
  for (const q of externalQuotas) {
    const wsCouncils = externalByWs.get(q.workspaceId!) ?? [];
    if (wsCouncils.length > 0) startedFirstCouncil += 1;
    if (wsCouncils.some((c) => c.status === 'accepted')) acceptedFirstCouncil += 1;
    const withDrafts = wsCouncils.filter((c) => Array.isArray(c.drafts) && c.drafts.length >= 1);
    if (withDrafts.length === 0) continue;
    deliveredFirstDraft += 1;
    const drafted = withDrafts
      .map((c) => ({ id: c.id, draftAtMs: getCouncilFirstDraftAtMs(c) }))
      .filter((x): x is { id: string; draftAtMs: number } => x.draftAtMs !== null)
      .sort((a, b) => a.draftAtMs - b.draftAtMs || a.id.localeCompare(b.id));
    const first = drafted[0] ?? null;
    activated.push({
      firstCouncilId: first?.id ?? withDrafts[0].id,
      firstDraftAtMs: first?.draftAtMs ?? null,
      councils: wsCouncils,
      draftedCouncils: drafted,
    });
  }

  const repeat7d = computeRepeatWindow(activated, 7, nowMs);
  const r14 = computeRepeatWindow(activated, 14, nowMs);
  const status: BetaFunnelRepeat14d['status'] =
    r14.eligibleUsers < REPEAT_14D_MIN_ELIGIBLE ? 'inconclusive'
      : r14.completedSecond * 100 >= REPEAT_14D_TARGET_PCT * r14.eligibleUsers ? 'on_track'
        : 'below_target';

  return {
    external: {
      invitesCreated: input.invites.length, activeInvites, inviteRedemptions,
      signedInUsers: externalQuotas.length, startedFirstCouncil, deliveredFirstDraft, acceptedFirstCouncil,
      activationRatePct: roundPct(deliveredFirstDraft, externalQuotas.length),
      outcomes,
      decisionImpact: {
        ...impactCounts,
        influencedRatePct: roundPct(impactCounts.changed + impactCounts.refined, impactCounts.totalRated),
      },
      repeat7d,
      repeat14d: { ...r14, windowDays: 14, targetPct: REPEAT_14D_TARGET_PCT, status },
      spend: {
        totalExternalSpendUsd: roundUsd(totalExternalSpendRaw),
        totalExternalCreditCapUsd: roundUsd(totalExternalCapRaw),
        avgSpendPerActivatedUserUsd: deliveredFirstDraft > 0 ? roundUsd(totalExternalSpendRaw / deliveredFirstDraft) : null,
        globalHostedSpendLast24hUsd: roundUsd(safeNonNeg(input.globalHostedSpendLast24hUsd)),
      },
    },
    internal: { workspaces: internalWs.size, totalCouncils: internalTotal, acceptedCouncils: internalAccepted },
  };
}
