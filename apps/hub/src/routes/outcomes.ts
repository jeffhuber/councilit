import type { Express, Request, Response } from 'express';
import {
  acceptDraft,
  computeAnalyticsLeaderboard,
  computeDecisionRoiSummary,
  DecisionImpactSchema,
  OutcomeRetroRatingSchema,
  ProtocolError,
  recordBlindVote,
  recordOutcomeRetro,
  type AnalyticsScope,
  type AnalyticsWindow,
  type Council,
  type DecisionImpactRecord,
  type ProblemCategory,
  type WorkspaceId,
} from '@councilit/shared';
import type { WarRoomUser } from '../auth.js';
import type { HostedCloudSeatRunner } from '../cloud-seats.js';
import type { CouncilStore } from '../store.js';

export interface OutcomeRouteDeps {
  store: CouncilStore;
  cloudSeats: HostedCloudSeatRunner;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  resolveAllowedWorkspace: (user: WarRoomUser, rawWs: unknown, res: Response) => WorkspaceId | null | undefined;
  mutateAuthorizedCouncilCas: <T>(
    user: WarRoomUser,
    councilId: string,
    eventType: string | ((council: Council) => string),
    mutate: (council: Council) => T,
  ) => Promise<{ council: Council; value: T } | null>;
  triggerRubricJudgeAsync: (council: Council) => void;
}

export function mountOutcomeRoutes(app: Express, deps: OutcomeRouteDeps): void {
  const {
    store,
    cloudSeats,
    requireWarRoomUser,
    resolveAllowedWorkspace,
    mutateAuthorizedCouncilCas,
    triggerRubricJudgeAsync,
  } = deps;

  app.post('/api/councils/:id/accept', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const councilId = String(req.params.id);
    try {
      const locked = await mutateAuthorizedCouncilCas(user, councilId, 'council.accepted', (council) => {
        // Admin may accept in any permitted workspace; non-admin members require explicit finalize capability for that workspace.
        if (!user.isAdmin && !user.finalizeWorkspaces.includes(council.workspaceId)) {
          throw new ProtocolError('ADMIN_REQUIRED', 'Only workspace admins or members with finalize permission can accept drafts.');
        }
        return acceptDraft(council, user.actorId, String(req.body?.draftHash ?? ''), undefined, {
          actorName: user.name || user.email,
        });
      });
      if (!locked) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      triggerRubricJudgeAsync(locked.council);
      res.json({ council: locked.council, accepted: locked.value });
    } catch (err) {
      const status =
        err instanceof ProtocolError && (err.code === 'FORBIDDEN_WORKSPACE' || err.code === 'ADMIN_REQUIRED')
          ? 403
          : err instanceof ProtocolError
            ? 409
            : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Accept failed' });
    }
  });

  app.post('/api/councils/:id/rubric-judge', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const councilId = String(req.params.id);
    const existing = await store.getCouncil(councilId);
    if (!existing) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (!user.allowedWorkspaces.includes(existing.workspaceId)) {
      res.status(403).json({ error: 'forbidden_workspace' });
      return;
    }
    if (!user.isAdmin && !user.finalizeWorkspaces.includes(existing.workspaceId)) {
      res.status(403).json({ error: 'admin_required', message: 'Only workspace admins or members with finalize permission can trigger the rubric judge.' });
      return;
    }
    if (existing.status !== 'accepted') {
      res.status(409).json({ error: 'Rubric judge can only run on an accepted council.' });
      return;
    }
    const allowPaidOverride = req.body?.allowPaidCloudSeats === true;
    if (!existing.allowPaidCloudSeats && !allowPaidOverride) {
      res.status(400).json({
        error: 'paid_seats_not_opted_in',
        message: 'Explicit allowPaidCloudSeats=true is required to run the hosted cross-vendor rubric judge (zero silent spillover).',
      });
      return;
    }
    if (!user.isAdmin) {
      const q = await store.getUserQuota(user.email);
      if (q && (q.spendUsd >= q.creditCapUsd || existing.budgetCapUsd > q.perCouncilCapUsd || existing.budgetCapUsd <= 0)) {
        res.status(402).json({ error: 'quota_exhausted', message: 'Introductory credit or per-council budget cap reached.' });
        return;
      }
    }
    if ((await store.getGlobalHostedSpendLast24h()) >= cloudSeats.getDailySpendCapUsd()) {
      res.status(503).json({ error: 'hub_daily_spend_cap_reached', message: 'Daily hosted spend limit reached.' });
      return;
    }
    const force = req.body?.force === true;
    const result = await cloudSeats.runRubricJudge(councilId, { allowPaidOverride, force });
    const updated = await store.getCouncil(councilId);
    res.json({ council: updated ?? existing, result });
  });

  app.post('/api/councils/:id/blind-vote', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const councilId = String(req.params.id);
    try {
      const locked = await mutateAuthorizedCouncilCas(user, councilId, 'council.blind_voted', (council) =>
        recordBlindVote(council, String(req.body?.winningSeatId ?? ''), req.body?.notes, undefined, {
          id: user.actorId,
          name: user.name || user.email,
        }),
      );
      if (!locked) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      res.json({ council: locked.council, evaluation: locked.value });
    } catch (err) {
      const status =
        err instanceof ProtocolError && (err.code === 'FORBIDDEN_WORKSPACE' || err.code === 'ADMIN_REQUIRED')
          ? 403
          : err instanceof ProtocolError && err.code === 'CONCURRENT_MODIFICATION'
            ? 409
            : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Vote failed' });
    }
  });

  app.post('/api/councils/:id/retro', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const parsedRating = OutcomeRetroRatingSchema.safeParse(req.body?.rating);
    if (!parsedRating.success) { res.status(400).json({ error: 'invalid_retro_rating' }); return; }
    const rawNotes = req.body?.notes;
    if (rawNotes !== undefined && (typeof rawNotes !== 'string' || rawNotes.length > 500)) {
      res.status(400).json({ error: 'notes must be a string of at most 500 characters' });
      return;
    }
    try {
      const locked = await mutateAuthorizedCouncilCas(user, String(req.params.id), 'council.retro_recorded', (council) =>
        recordOutcomeRetro(council, parsedRating.data, rawNotes, { id: user.actorId, name: user.name || user.email }),
      );
      if (!locked) { res.status(404).json({ error: 'not_found' }); return; }
      res.json({ council: locked.council, outcomeRetro: locked.value });
    } catch (err) {
      const status =
        err instanceof ProtocolError && (err.code === 'FORBIDDEN_WORKSPACE' || err.code === 'ADMIN_REQUIRED')
          ? 403
          : err instanceof ProtocolError && (err.code === 'COUNCIL_NOT_ACCEPTED' || err.code === 'CONCURRENT_MODIFICATION')
            ? 409
            : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Retro failed' });
    }
  });

  app.post('/api/councils/:id/decision-impact', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const parsedImpact = DecisionImpactSchema.safeParse(req.body?.impact);
    if (!parsedImpact.success) { res.status(400).json({ error: 'invalid_decision_impact' }); return; }
    const allowedStatuses = new Set(['accepted', 'killed', 'ready_to_accept', 'needs_preference', 'needs_evidence', 'degraded']);
    try {
      const locked = await mutateAuthorizedCouncilCas(user, String(req.params.id), 'council.decision_impact_recorded', (council) => {
        if (!user.isAdmin && !user.finalizeWorkspaces.includes(council.workspaceId)) {
          throw new ProtocolError('ADMIN_REQUIRED', 'Only workspace admins or members with finalize permission can record decision impact.');
        }
        if (!allowedStatuses.has(council.status)) {
          throw new ProtocolError('COUNCIL_NOT_DECIDED', 'Decision impact can only be recorded after a council reaches a decision, gate, or close.');
        }
        const prevMs = Date.parse(council.updatedAt);
        const recordedAt = new Date(Number.isFinite(prevMs) ? Math.max(Date.now(), prevMs + 1) : Date.now()).toISOString();
        const record: DecisionImpactRecord = {
          impact: parsedImpact.data,
          recordedAt,
          actorId: user.actorId,
          actorName: user.name || user.email,
        };
        council.decisionImpact = record;
        council.updatedAt = recordedAt;
        council.nextCursor += 1;
        return record;
      });
      if (!locked) { res.status(404).json({ error: 'not_found' }); return; }
      res.json({ council: locked.council, decisionImpact: locked.value });
    } catch (err) {
      const status =
        err instanceof ProtocolError && (err.code === 'FORBIDDEN_WORKSPACE' || err.code === 'ADMIN_REQUIRED')
          ? 403
          : err instanceof ProtocolError && (err.code === 'COUNCIL_NOT_DECIDED' || err.code === 'CONCURRENT_MODIFICATION')
            ? 409
            : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Decision impact failed' });
    }
  });

  app.get('/api/analytics', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res);
    if (!user) return;
    const rawWindow = req.query.window ? String(req.query.window) : 'all';
    if (rawWindow !== '7d' && rawWindow !== '30d' && rawWindow !== 'all') {
      res.status(400).json({ error: 'window must be 7d, 30d, or all' });
      return;
    }
    const window = rawWindow as AnalyticsWindow;
    const rawScope = req.query.scope ? String(req.query.scope) : 'workspace';
    if (rawScope !== 'me' && rawScope !== 'workspace' && rawScope !== 'global') {
      res.status(400).json({ error: 'scope must be me, workspace, or global' });
      return;
    }
    const scope = rawScope as AnalyticsScope;
    const ws = resolveAllowedWorkspace(user, req.query.workspace, res);
    if (ws === null) return;
    const activeWs = ws ?? user.allowedWorkspaces[0];
    const activeWsSettings = activeWs ? await store.getWorkspaceSettings(activeWs) : null;
    const globalOptIn = Boolean(activeWsSettings?.shareGlobalLeaderboard);
    const category = req.query.category ? (String(req.query.category) as ProblemCategory) : undefined;

    let councils: Council[] = [];
    let anonymizeSeats = false;
    let optedInWorkspaceCount: number | undefined;
    if (scope === 'global') {
      const optedIn = await store.listGlobalLeaderboardWorkspaces();
      optedInWorkspaceCount = optedIn.length;
      if (optedIn.length > 0) {
        const optedSet = new Set(optedIn);
        // Never include confidential or still-sealed/in-flight councils in cross-workspace global analytics
        councils = (await store.listCouncils()).filter(
          (c) =>
            optedSet.has(c.workspaceId) &&
            c.dataClass !== 'confidential' &&
            c.status !== 'briefed' &&
            c.status !== 'round1_blind' &&
            !c.contributions.some((x) => !x.stale && x.sealed),
        );
      }
      anonymizeSeats = true;
    } else if (scope === 'me') {
      const userQuota = user.email ? await store.getUserQuota(user.email) : null;
      const personalWs = userQuota?.workspaceId ?? (user.isAdmin ? user.allowedWorkspaces.find((w) => w === 'personal') : undefined);
      const allAllowed = (await store.listCouncils()).filter((c) => user.allowedWorkspaces.includes(c.workspaceId));
      const actorIds = new Set([user.actorId, user.email].filter(Boolean));
      councils = allAllowed.filter((c) => (personalWs && c.workspaceId === personalWs) || (c.accepted && actorIds.has(c.accepted.ownerId)));
    } else {
      const all = await store.listCouncils(ws);
      councils = ws ? all : all.filter((c) => user.allowedWorkspaces.includes(c.workspaceId));
    }

    const leaderboard = computeAnalyticsLeaderboard(councils, { category, window, anonymizeSeats });
    const roiSummary = computeDecisionRoiSummary(councils, { category, window });
    res.json({
      leaderboard,
      roiSummary,
      totalCouncils: roiSummary.totalCouncils,
      window,
      scope,
      globalOptIn,
      ...(optedInWorkspaceCount !== undefined ? { optedInWorkspaceCount } : {}),
    });
  });
}
