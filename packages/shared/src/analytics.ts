import { getModelCatalogEntry, type HostedSeatVendor } from './models.js';
import { isContributionVendorVerified, normalizeVendor } from './protocol.js';
import type {
  AnalyticsWindow,
  Council,
  CouncilDeltaSummary,
  CouncilParticipantScore,
  DecisionRoiSummary,
  LeaderboardRow,
  ProblemCategory,
} from './types.js';

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
}

const WINDOW_MS: Record<Exclude<AnalyticsWindow, 'all'>, number> = {
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

function matchesWindow(council: Council, window: AnalyticsWindow | undefined, nowMs: number): boolean {
  if (!window || window === 'all') return true;
  const createdMs = Date.parse(council.createdAt);
  if (!Number.isFinite(createdMs)) return false;
  return createdMs >= nowMs - WINDOW_MS[window];
}

const CANONICAL_GLOBAL_VENDORS = new Set<HostedSeatVendor>(['anthropic', 'openai', 'google', 'xai']);

const CANONICAL_GLOBAL_XAI_MODELS = new Set(['grok-4', 'grok-4-0709', 'grok-4-fast', 'grok-4-fast-reasoning', 'grok-4-fast-non-reasoning', 'grok-3', 'grok-3-mini']);

function canonicalizeGlobalIdentity(vendor: string, modelId: string): { seatId: string; vendor: string; modelId: string } | null {
  const normVendor = normalizeVendor(vendor);
  if (!CANONICAL_GLOBAL_VENDORS.has(normVendor as HostedSeatVendor)) return null;
  const v = normVendor as HostedSeatVendor;
  const catalog = getModelCatalogEntry(modelId);
  const bareXai = modelId.trim().toLowerCase().replace(/^(?:x-ai|xai)\//, '');
  const safeModel =
    (catalog && catalog.vendor === v ? catalog.id : null) ??
    (v === 'xai' && CANONICAL_GLOBAL_XAI_MODELS.has(bareXai) ? bareXai : null) ??
    'other';
  return { seatId: v, vendor: v, modelId: safeModel };
}

export function computeAnalyticsLeaderboard(
  councils: Council[],
  options?: {
    category?: ProblemCategory;
    workspaceId?: string;
    window?: AnalyticsWindow;
    now?: Date;
    anonymizeSeats?: boolean;
  },
): LeaderboardRow[] {
  const nowMs = (options?.now ?? new Date()).getTime();
  const filtered = councils.filter((c) => {
    if (options?.category && c.category !== options.category) return false;
    if (options?.workspaceId && c.workspaceId !== options.workspaceId) return false;
    if (!matchesWindow(c, options?.window, nowMs)) return false;
    return true;
  });

  const groups = new Map<
    string,
    {
      seatId: string;
      vendor: string;
      modelId: string;
      councilIds: Set<string>;
      slotCount: number;
      blindWins: number;
      p0p1Raised: number;
      p0p1Accepted: number;
      soloCatches: number;
      citationsChecked: number;
      citationsPassed: number;
      onTimeCount: number;
      latencies: number[];
      totalCostUsd: number;
      rubricScores: number[];
      rubricAccuracy: number[];
      rubricAlpha: number[];
      rubricCritique: number[];
      rubricDiscipline: number[];
    }
  >();

  for (const council of filtered) {
    for (const metrics of Object.values(council.seatMetrics)) {
      let displaySeatId = metrics.seatId;
      let displayVendor = metrics.vendor;
      let displayModelId = metrics.modelId;
      if (options?.anonymizeSeats) {
        const canon = canonicalizeGlobalIdentity(metrics.vendor, metrics.modelId);
        if (!canon) continue;
        displaySeatId = canon.seatId;
        displayVendor = canon.vendor;
        displayModelId = canon.modelId;
      }
      const key = `${displaySeatId}::${displayVendor}::${displayModelId}`;
      const existing = groups.get(key) ?? {
        seatId: displaySeatId,
        vendor: displayVendor,
        modelId: displayModelId,
        councilIds: new Set<string>(),
        slotCount: 0,
        blindWins: 0,
        p0p1Raised: 0,
        p0p1Accepted: 0,
        soloCatches: 0,
        citationsChecked: 0,
        citationsPassed: 0,
        onTimeCount: 0,
        latencies: [],
        totalCostUsd: 0,
        rubricScores: [],
        rubricAccuracy: [],
        rubricAlpha: [],
        rubricCritique: [],
        rubricDiscipline: [],
      };

      existing.councilIds.add(council.id);
      existing.slotCount += 1;
      if (metrics.blindWinner) existing.blindWins += 1;
      existing.p0p1Raised += metrics.p0Raised + metrics.p1Raised;
      existing.p0p1Accepted += metrics.p0Accepted + metrics.p1Accepted;
      existing.soloCatches += metrics.soloCatches;
      existing.citationsChecked += metrics.citationsChecked;
      existing.citationsPassed += metrics.citationsPassed;
      if (!metrics.timedOut) existing.onTimeCount += 1;
      if (metrics.latencyMs !== null) existing.latencies.push(metrics.latencyMs);
      existing.totalCostUsd += metrics.costUsd;

      groups.set(key, existing);
    }

    for (const ev of council.evaluations) {
      if (ev.evaluatorType === 'cross_vendor_rubric' && ev.scores) {
        let key = `${ev.seatId}::${ev.vendor}::${ev.modelId}`;
        if (options?.anonymizeSeats) {
          const canon = canonicalizeGlobalIdentity(ev.vendor, ev.modelId);
          if (!canon) continue;
          key = `${canon.seatId}::${canon.vendor}::${canon.modelId}`;
        }
        const g = groups.get(key);
        if (g) {
          g.rubricScores.push(ev.scores.overall);
          g.rubricAccuracy.push(ev.scores.accuracy);
          g.rubricAlpha.push(ev.scores.alpha);
          g.rubricCritique.push(ev.scores.critique);
          g.rubricDiscipline.push(ev.scores.discipline);
        }
      }
    }
  }

  const avg2 = (arr: number[]): number | null =>
    arr.length > 0 ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : null;

  return Array.from(groups.values())
    .map((g): LeaderboardRow => {
      const participated = g.councilIds.size;
      return {
        seatId: g.seatId,
        vendor: g.vendor,
        modelId: g.modelId,
        councilsParticipated: participated,
        blindWins: g.blindWins,
        blindWinRate: participated > 0 ? Number((Math.min(1, g.blindWins / participated) * 100).toFixed(1)) : 0,
        p0p1Raised: g.p0p1Raised,
        p0p1Accepted: g.p0p1Accepted,
        p0p1AcceptRate: g.p0p1Raised > 0 ? Number(((g.p0p1Accepted / g.p0p1Raised) * 100).toFixed(1)) : 0,
        soloCatches: g.soloCatches,
        citationPassRate:
          g.citationsChecked > 0 ? Number(((g.citationsPassed / g.citationsChecked) * 100).toFixed(1)) : null,
        onTimeRate: g.slotCount > 0 ? Number(((g.onTimeCount / g.slotCount) * 100).toFixed(1)) : 0,
        medianLatencyMs: median(g.latencies),
        totalCostUsd: Number(g.totalCostUsd.toFixed(4)),
        avgRubricOverall: avg2(g.rubricScores),
        avgRubricAccuracy: avg2(g.rubricAccuracy),
        avgRubricAlpha: avg2(g.rubricAlpha),
        avgRubricCritique: avg2(g.rubricCritique),
        avgRubricDiscipline: avg2(g.rubricDiscipline),
        rubricCount: g.rubricScores.length,
      };
    })
    .sort((a, b) => b.blindWinRate - a.blindWinRate || b.p0p1AcceptRate - a.p0p1AcceptRate || b.soloCatches - a.soloCatches);
}

const VERIFIED_STATUSES = new Set<Council['status']>(['accepted', 'ready_to_accept', 'needs_preference', 'needs_evidence']);

export function computeDecisionRoiSummary(
  councils: Council[],
  options?: { category?: ProblemCategory; workspaceId?: string; window?: AnalyticsWindow; now?: Date },
): DecisionRoiSummary {
  const nowMs = (options?.now ?? new Date()).getTime();
  const filtered = councils.filter(
    (c) =>
      (!options?.category || c.category === options.category) &&
      (!options?.workspaceId || c.workspaceId === options.workspaceId) &&
      matchesWindow(c, options?.window, nowMs),
  );
  let acceptedCouncils = 0, critiquedCouncils = 0, p0p1RevisionLiftCount = 0, uniqueCatchCount = 0;
  let totalSpendRaw = 0, verifiedCount = 0, verifiedSpendRaw = 0, aiWorkUnits = 0, humanTouches = 0;
  let heldUp = 0, mixed = 0, reversed = 0;
  const turnaroundsSec: number[] = [];

  for (const c of filtered) {
    const activeContribs = c.contributions.filter((x) => !x.stale);
    if (c.status === 'accepted') acceptedCouncils += 1;
    if (c.findings.length > 0 || activeContribs.some((x) => x.kind === 'critique' || x.kind === 'sign_off')) {
      critiquedCouncils += 1;
      if (c.findings.some((f) => (f.severity === 'P0' || f.severity === 'P1') && f.status === 'accepted')) p0p1RevisionLiftCount += 1;
    }
    let metricsSpend = 0;
    for (const m of Object.values(c.seatMetrics)) {
      uniqueCatchCount += m.soloCatches;
      metricsSpend += m.costUsd ?? 0;
    }
    const spend = Math.max(c.spentUsd ?? 0, metricsSpend);
    totalSpendRaw += spend;
    if (VERIFIED_STATUSES.has(c.status) && c.drafts.length > 0) {
      verifiedCount += 1;
      verifiedSpendRaw += spend;
    }
    if (c.drafts.length > 0) {
      const sec = (Date.parse(c.drafts[c.drafts.length - 1].createdAt) - Date.parse(c.createdAt)) / 1000;
      if (Number.isFinite(sec) && sec >= 0) turnaroundsSec.push(Math.round(sec));
    }
    aiWorkUnits += activeContribs.filter((x) => x.kind !== 'owner_steer' && x.kind !== 'system').length + c.findings.length;
    humanTouches += 1 + activeContribs.filter((x) => x.kind === 'owner_steer').length;
    if (c.outcomeRetro?.rating === 'held_up') heldUp += 1;
    else if (c.outcomeRetro?.rating === 'mixed') mixed += 1;
    else if (c.outcomeRetro?.rating === 'reversed') reversed += 1;
  }

  const totalRated = heldUp + mixed + reversed;
  const pct = (n: number, d: number) => (d > 0 ? Number(((n / d) * 100).toFixed(1)) : null);
  return {
    totalCouncils: filtered.length,
    acceptedCouncils,
    critiquedCouncils,
    p0p1RevisionLiftCount,
    p0p1RevisionLiftRate: pct(p0p1RevisionLiftCount, critiquedCouncils),
    uniqueCatchCount,
    totalSpendUsd: Number(totalSpendRaw.toFixed(4)),
    avgCostPerVerifiedDecisionUsd: verifiedCount > 0 ? Number((verifiedSpendRaw / verifiedCount).toFixed(4)) : null,
    medianTurnaroundSec: median(turnaroundsSec),
    attentionCompressionRatio: humanTouches > 0 ? Number((aiWorkUnits / humanTouches).toFixed(1)) : null,
    retro: { totalRated, heldUp, mixed, reversed, heldUpRate: pct(heldUp, totalRated) },
  };
}

export function computeCouncilDelta(
  council: Council,
  options?: { includePeerSummaries?: boolean },
): CouncilDeltaSummary {
  const activeContribs = council.contributions.filter((c) => !c.stale);
  const isSealed = council.status === 'briefed' || council.status === 'round1_blind' || activeContribs.some((c) => c.sealed);
  if (isSealed) {
    return {
      verdict: 'in_progress',
      headline: 'Blind Round 1 is still sealed; value-add summary unlocks after unseal and synthesis.',
      highlights: [],
      distinctVendors: 0,
      proposalsCount: 0,
      critiqueCount: 0,
      p0p1Caught: 0,
      p0p1Accepted: 0,
      soloCatches: 0,
      draftRevisions: council.drafts.length,
      dissentPreservedCount: 0,
      blindWinnerSeatId: null,
      topContributorSeatId: null,
      participantScores: [],
    };
  }

  const proposals = activeContribs.filter((c) => c.kind === 'proposal');
  const critiques = activeContribs.filter((c) => c.kind === 'critique' || c.kind === 'sign_off');
  const seatById = new Map(council.seats.map((s) => [s.seatId, s]));
  const distinctVendors = new Set(
    proposals
      .filter((p) => isContributionVendorVerified(council, p))
      .map((p) => normalizeVendor(seatById.get(p.seatId)?.vendor ?? p.vendor ?? ''))
      .filter((v) => v && v !== 'custom' && v !== 'unknown'),
  ).size;

  const p0p1Findings = council.findings.filter((f) => f.severity === 'P0' || f.severity === 'P1');
  const acceptedP0P1 = p0p1Findings.filter((f) => f.status === 'accepted');
  const dissentPreserved = council.findings.filter((f) => f.status === 'rejected' && Boolean(f.dispositionReason));

  const rubricLists = new Map<string, Array<{ overall: number; accuracy: number; alpha: number; critique: number; discipline: number }>>();
  for (const ev of council.evaluations) {
    if (ev.evaluatorType === 'cross_vendor_rubric' && ev.scores) {
      const list = rubricLists.get(ev.seatId) ?? [];
      list.push(ev.scores);
      rubricLists.set(ev.seatId, list);
    }
  }
  const avgField = (list: Array<Record<string, number>>, key: string): number =>
    Number((list.reduce((s, item) => s + (item[key] ?? 0), 0) / list.length).toFixed(2));

  let totalSoloCatches = 0;
  let blindWinnerSeatId: string | null = null;
  const participantScores: CouncilParticipantScore[] = [];

  for (const metrics of Object.values(council.seatMetrics)) {
    const seat = seatById.get(metrics.seatId);
    const participated =
      activeContribs.some((c) => c.seatId === metrics.seatId) ||
      council.drafts.some((d) => d.chairSeatId === metrics.seatId) ||
      rubricLists.has(metrics.seatId);
    if (!participated) continue;
    totalSoloCatches += metrics.soloCatches;
    if (metrics.blindWinner && !blindWinnerSeatId) blindWinnerSeatId = metrics.seatId;
    const evals = rubricLists.get(metrics.seatId);
    const rubric = evals && evals.length > 0
      ? {
          overall: avgField(evals, 'overall'),
          accuracy: avgField(evals, 'accuracy'),
          alpha: avgField(evals, 'alpha'),
          critique: avgField(evals, 'critique'),
          discipline: avgField(evals, 'discipline'),
        }
      : null;
    const p0p1Raised = metrics.p0Raised + metrics.p1Raised;
    const p0p1Accepted = metrics.p0Accepted + metrics.p1Accepted;
    const deterministicScore = Math.min(
      100,
      40 +
        (metrics.blindWinner ? 25 : 0) +
        Math.min(25, p0p1Accepted * 12) +
        Math.min(15, metrics.soloCatches * 10) +
        (!metrics.timedOut ? 10 : 0),
    );
    const contributionScore = rubric ? Number((rubric.overall * 10).toFixed(1)) : deterministicScore;
    participantScores.push({
      seatId: metrics.seatId,
      vendor: metrics.vendor,
      modelId: metrics.modelId,
      role: seat?.role ?? 'proposer',
      rubricOverall: rubric ? rubric.overall : null,
      rubricAccuracy: rubric ? rubric.accuracy : null,
      rubricAlpha: rubric ? rubric.alpha : null,
      rubricCritique: rubric ? rubric.critique : null,
      rubricDiscipline: rubric ? rubric.discipline : null,
      p0p1Raised,
      p0p1Accepted,
      soloCatches: metrics.soloCatches,
      blindWinner: metrics.blindWinner,
      costUsd: Number((metrics.costUsd ?? 0).toFixed(4)),
      contributionScore,
    });
  }

  participantScores.sort(
    (a, b) =>
      (b.rubricOverall ?? -1) - (a.rubricOverall ?? -1) ||
      b.contributionScore - a.contributionScore ||
      b.p0p1Accepted - a.p0p1Accepted ||
      b.soloCatches - a.soloCatches,
  );

  const topContributor = participantScores[0] ?? null;
  const draftRevisions = council.drafts.length;

  let verdict: CouncilDeltaSummary['verdict'];
  let headline: string;
  if (draftRevisions === 0) {
    verdict = 'in_progress';
    headline = `Collected ${proposals.length} blind proposal(s) across ${distinctVendors} verified vendor(s); awaiting Chair synthesis.`;
  } else if (acceptedP0P1.length > 0) {
    verdict = 'material_improvement';
    headline = `Multi-model critique caught ${acceptedP0P1.length} critical (P0/P1) flaw${acceptedP0P1.length === 1 ? '' : 's'} that improved the decision across ${draftRevisions} draft${draftRevisions === 1 ? '' : 's'}.`;
  } else if (distinctVendors >= 2) {
    verdict = 'corroborated';
    headline = `${distinctVendors} independent verified model vendors corroborated the recommendation${dissentPreserved.length > 0 ? ` while preserving ${dissentPreserved.length} documented trade-off(s)` : ''}.`;
  } else {
    verdict = 'single_perspective';
    headline = 'Fewer than 2 verified vendor families participated — limited cross-model verification compared to a single AI tool.';
  }

  const includePeerSummaries = options?.includePeerSummaries !== false;
  const highlights: string[] = [];
  if (includePeerSummaries) {
    for (const f of acceptedP0P1.slice(0, 3)) {
      highlights.push(`[${f.severity} caught by ${f.seatId}] ${f.summary}`);
    }
  } else if (acceptedP0P1.length > 0) {
    highlights.push(`${acceptedP0P1.length} accepted P0/P1 critique finding(s) incorporated into the decision.`);
  }
  if (totalSoloCatches > 0) {
    highlights.push(`${totalSoloCatches} unique solo catch${totalSoloCatches === 1 ? '' : 'es'} surfaced by only one model.`);
  }
  if (dissentPreserved.length > 0) {
    highlights.push(`${dissentPreserved.length} rejected/minority finding${dissentPreserved.length === 1 ? '' : 's'} preserved with explicit Chair rationale (anti-whitewashing).`);
  }
  if (topContributor?.rubricOverall != null) {
    highlights.push(`Top rubric contributor: ${topContributor.seatId} (${topContributor.modelId}) at ${topContributor.rubricOverall.toFixed(1)}/10.`);
  } else if (blindWinnerSeatId) {
    highlights.push(`Owner Blind Vote winner: ${blindWinnerSeatId}.`);
  }

  return {
    verdict,
    headline,
    highlights,
    distinctVendors,
    proposalsCount: proposals.length,
    critiqueCount: critiques.length,
    p0p1Caught: p0p1Findings.length,
    p0p1Accepted: acceptedP0P1.length,
    soloCatches: totalSoloCatches,
    draftRevisions,
    dissentPreservedCount: dissentPreserved.length,
    blindWinnerSeatId,
    topContributorSeatId: topContributor?.seatId ?? null,
    participantScores,
  };
}
