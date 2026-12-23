import type { Council, DecisionRoiSummary, LeaderboardRow, ProblemCategory } from './types.js';

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
}

export function computeAnalyticsLeaderboard(
  councils: Council[],
  options?: { category?: ProblemCategory; workspaceId?: string },
): LeaderboardRow[] {
  const filtered = councils.filter((c) => {
    if (options?.category && c.category !== options.category) return false;
    if (options?.workspaceId && c.workspaceId !== options.workspaceId) return false;
    return true;
  });

  const groups = new Map<
    string,
    {
      seatId: string;
      vendor: string;
      modelId: string;
      participated: number;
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
      const key = `${metrics.seatId}::${metrics.modelId}`;
      const existing = groups.get(key) ?? {
        seatId: metrics.seatId,
        vendor: metrics.vendor,
        modelId: metrics.modelId,
        participated: 0,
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

      existing.participated += 1;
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
        const key = `${ev.seatId}::${ev.modelId}`;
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
    .map((g): LeaderboardRow => ({
      seatId: g.seatId,
      vendor: g.vendor,
      modelId: g.modelId,
      councilsParticipated: g.participated,
      blindWins: g.blindWins,
      blindWinRate: g.participated > 0 ? Number(((g.blindWins / g.participated) * 100).toFixed(1)) : 0,
      p0p1Raised: g.p0p1Raised,
      p0p1Accepted: g.p0p1Accepted,
      p0p1AcceptRate: g.p0p1Raised > 0 ? Number(((g.p0p1Accepted / g.p0p1Raised) * 100).toFixed(1)) : 0,
      soloCatches: g.soloCatches,
      citationPassRate:
        g.citationsChecked > 0 ? Number(((g.citationsPassed / g.citationsChecked) * 100).toFixed(1)) : null,
      onTimeRate: g.participated > 0 ? Number(((g.onTimeCount / g.participated) * 100).toFixed(1)) : 0,
      medianLatencyMs: median(g.latencies),
      totalCostUsd: Number(g.totalCostUsd.toFixed(4)),
      avgRubricOverall: avg2(g.rubricScores),
      avgRubricAccuracy: avg2(g.rubricAccuracy),
      avgRubricAlpha: avg2(g.rubricAlpha),
      avgRubricCritique: avg2(g.rubricCritique),
      avgRubricDiscipline: avg2(g.rubricDiscipline),
      rubricCount: g.rubricScores.length,
    }))
    .sort((a, b) => b.blindWinRate - a.blindWinRate || b.p0p1AcceptRate - a.p0p1AcceptRate || b.soloCatches - a.soloCatches);
}

const VERIFIED_STATUSES = new Set<Council['status']>(['accepted', 'ready_to_accept', 'needs_preference', 'needs_evidence']);

export function computeDecisionRoiSummary(
  councils: Council[],
  options?: { category?: ProblemCategory; workspaceId?: string },
): DecisionRoiSummary {
  const filtered = councils.filter(
    (c) => (!options?.category || c.category === options.category) && (!options?.workspaceId || c.workspaceId === options.workspaceId),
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
