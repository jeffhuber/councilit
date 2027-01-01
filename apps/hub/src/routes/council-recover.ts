import type { Express, Request, Response } from 'express';
import {
  MAX_HOSTED_CLOUD_BUDGET_CAP_USD,
  openThoroughCritiqueRound,
  ProtocolError,
  recoverChairAssignment,
  recoverFailedProposers,
  retireExpiredAssignments,
  type Council,
} from '@councilit/shared';
import type { WarRoomUser } from '../auth.js';
import { assessChairReadiness, buildChairSeatForSelector } from '../byoo.js';
import type { HostedCloudSeatRunner } from '../cloud-seats.js';
import type { CouncilStore } from '../store.js';
import type { RunnerBroker, WakeDispatcher } from '../wakes.js';

export interface CouncilRecoverRouteDeps {
  store: CouncilStore;
  wakes: WakeDispatcher;
  cloudSeats: HostedCloudSeatRunner;
  runnerBroker: RunnerBroker;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  mutateAuthorizedCouncilCas: <T>(
    user: WarRoomUser,
    councilId: string,
    eventType: string | ((council: Council) => string),
    mutate: (council: Council) => T,
  ) => Promise<{ council: Council; value: T } | null>;
  triggerHostedCloudAsync: (council: Council) => void;
}

export function mountCouncilRecoverRoutes(app: Express, deps: CouncilRecoverRouteDeps): void {
  const { store, wakes, cloudSeats, runnerBroker, requireWarRoomUser, mutateAuthorizedCouncilCas, triggerHostedCloudAsync } = deps;

  app.post('/api/councils/:id/recover', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const councilId = String(req.params.id);
    const action = req.body?.action;
    if (action !== 'retry_assignment' && action !== 'reassign_chair' && action !== 'retry_proposers' && action !== 'open_critique') {
      res.status(400).json({ error: 'action must be retry_assignment, reassign_chair, retry_proposers, or open_critique' });
      return;
    }
    try {
      if (action === 'open_critique') {
        const rawRev = req.body?.expectedBriefRevision;
        if (rawRev !== undefined && (!Number.isInteger(rawRev) || Number(rawRev) < 1)) {
          throw new ProtocolError('INVALID_INPUT', 'expectedBriefRevision must be a positive integer.');
        }
        const locked = await mutateAuthorizedCouncilCas(user, councilId, 'council.critique_opened', (council) => {
          if (!user.isAdmin) throw new ProtocolError('ADMIN_REQUIRED', 'Only workspace admins can open a critique round.');
          if (req.body?.budgetCapUsd !== undefined) {
            const reqCap = typeof req.body.budgetCapUsd === 'number' ? req.body.budgetCapUsd : Number.NaN;
            if (!council.allowPaidCloudSeats) {
              throw new ProtocolError('PAID_SEATS_NOT_OPTED_IN', 'Cannot set budgetCapUsd on open_critique when allowPaidCloudSeats is false.');
            }
            if (!Number.isFinite(reqCap) || reqCap <= 0 || reqCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD || reqCap < council.budgetCapUsd) {
              throw new ProtocolError('INVALID_INPUT', `budgetCapUsd must be >= current cap ($${council.budgetCapUsd.toFixed(2)}) and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)}.`);
            }
            council.budgetCapUsd = reqCap;
          }
          return openThoroughCritiqueRound(council, { expectedBriefRevision: rawRev as number | undefined });
        });
        if (!locked) { res.status(404).json({ error: 'not_found' }); return; }
        let wakeResults: Awaited<ReturnType<typeof wakes.dispatch>> = [];
        try {
          wakeResults = await wakes.dispatch({
            eventType: 'council.round_opened',
            council: locked.council,
            targetSeats: locked.value.criticSeatIds,
            detail: `Opened Round-${locked.value.round} peer critique for ${locked.council.id} (${locked.value.draftHash}).`,
            idempotencySalt: `open_critique:${locked.value.assignmentIds.join(',')}`,
          });
        } catch { wakeResults = []; }
        void cloudSeats.dispatchForCouncil(locked.council.id).catch(() => {});
        res.json({ council: locked.council, recovery: locked.value, wakes: wakeResults });
        return;
      }
      if (action === 'retry_proposers') {
        const rawRev = req.body?.expectedBriefRevision;
        if (rawRev !== undefined && (!Number.isInteger(rawRev) || Number(rawRev) < 1)) {
          throw new ProtocolError('INVALID_INPUT', 'expectedBriefRevision must be a positive integer.');
        }
        let seatIds: string[] | undefined;
        if (req.body?.seatIds !== undefined) {
          if (!Array.isArray(req.body.seatIds) || req.body.seatIds.length === 0 || !req.body.seatIds.every((s: unknown) => typeof s === 'string' && s.trim().length > 0)) {
            throw new ProtocolError('INVALID_INPUT', 'seatIds must be a non-empty array of proposer seat IDs.');
          }
          seatIds = (req.body.seatIds as string[]).map((s) => s.trim());
        }
        const locked = await mutateAuthorizedCouncilCas(user, councilId, 'council.proposers_retried', (council) => {
          if (!user.isAdmin) throw new ProtocolError('ADMIN_REQUIRED', 'Only workspace admins can retry failed proposers.');
          if (req.body?.budgetCapUsd !== undefined) {
            const reqCap = typeof req.body.budgetCapUsd === 'number' ? req.body.budgetCapUsd : Number.NaN;
            if (!council.allowPaidCloudSeats) {
              throw new ProtocolError('PAID_SEATS_NOT_OPTED_IN', 'Cannot set budgetCapUsd on retry_proposers when allowPaidCloudSeats is false.');
            }
            if (!Number.isFinite(reqCap) || reqCap <= 0 || reqCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD || reqCap < council.budgetCapUsd) {
              throw new ProtocolError(
                'INVALID_INPUT',
                `budgetCapUsd must be >= current cap ($${council.budgetCapUsd.toFixed(2)}) and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)}.`,
              );
            }
            council.budgetCapUsd = reqCap;
          }
          return recoverFailedProposers(council, { seatIds, expectedBriefRevision: rawRev as number | undefined });
        });
        if (!locked) { res.status(404).json({ error: 'not_found' }); return; }
        let wakeResults: Awaited<ReturnType<typeof wakes.dispatch>> = [];
        try {
          wakeResults = await wakes.dispatch({
            eventType: 'council.round_opened',
            council: locked.council,
            targetSeats: locked.value.retriedSeatIds,
            detail: `Retried failed Round 1 proposer(s) [${locked.value.retriedSeatIds.join(', ')}] on ${locked.council.id}.`,
            idempotencySalt: `retry_proposers:${locked.value.assignmentIds.join(',')}`,
          });
        } catch { wakeResults = []; }
        void cloudSeats.dispatchForCouncil(locked.council.id).catch(() => {});
        res.json({ council: locked.council, recovery: locked.value, wakes: wakeResults });
        return;
      }
      const locked = await mutateAuthorizedCouncilCas(user, councilId, 'council.recovered', (council) => {
        if (!user.isAdmin) {
          throw new ProtocolError('ADMIN_REQUIRED', 'Only workspace admins can recover or reassign the Chair.');
        }
        const runtimeCaps = {
          runner: runnerBroker.getStatus!(council.workspaceId),
          hostedProviders: cloudSeats.getConfiguredProviders(),
          xaiConfigured: cloudSeats.isVendorConfigured('xai'),
          hasDevinWebhook: Boolean(wakes.resolveDevinWebhook(council.workspaceId)),
        };
        let newChairSeat;
        if (action === 'reassign_chair') {
          const chair = typeof req.body?.chair === 'string' ? req.body.chair.trim() : '';
          if (!chair) throw new ProtocolError('INVALID_INPUT', 'reassign_chair requires chair.');
          const allowPaid = Boolean(council.allowPaidCloudSeats) || req.body?.allowPaidCloudSeats === true;
          newChairSeat = buildChairSeatForSelector({ chair, allowPaidCloudSeats: allowPaid, capabilities: runtimeCaps });
          if (newChairSeat.wakeMode === 'byok_api') {
            const reqCap = typeof req.body?.budgetCapUsd === 'number' ? req.body.budgetCapUsd : undefined;
            const effectiveCap = reqCap !== undefined ? reqCap : council.budgetCapUsd;
            if (!Number.isFinite(effectiveCap) || effectiveCap <= 0 || effectiveCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD) {
              throw new ProtocolError('BUDGET_CAP_REQUIRED', `Enabling hub-chair on a $0 council requires explicit budgetCapUsd (> 0 and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD}).`);
            }
            council.allowPaidCloudSeats = true;
            council.budgetCapUsd = effectiveCap;
          }
        } else if (req.body?.budgetCapUsd !== undefined) {
          const reqCap = typeof req.body.budgetCapUsd === 'number' ? req.body.budgetCapUsd : Number.NaN;
          if (!council.allowPaidCloudSeats) {
            throw new ProtocolError('PAID_SEATS_NOT_OPTED_IN', 'Cannot set budgetCapUsd on retry_assignment when allowPaidCloudSeats is false.');
          }
          if (!Number.isFinite(reqCap) || reqCap <= 0 || reqCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD || reqCap < council.budgetCapUsd) {
            throw new ProtocolError(
              'INVALID_INPUT',
              `budgetCapUsd must be >= current cap ($${council.budgetCapUsd.toFixed(2)}) and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)}.`,
            );
          }
          council.budgetCapUsd = reqCap;
        }
        const rawRev = req.body?.expectedBriefRevision;
        if (rawRev !== undefined && (!Number.isInteger(rawRev) || Number(rawRev) < 1)) {
          throw new ProtocolError('INVALID_INPUT', 'expectedBriefRevision must be a positive integer.');
        }
        const recovery = recoverChairAssignment(council, {
          action,
          newChairSeat,
          expectedBriefRevision: rawRev as number | undefined,
        });
        return { recovery, runtimeCaps };
      });
      if (!locked) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      for (const revokedId of locked.value.recovery.revokedAssignmentIds) {
        await store.revokeTokensByAssignment(revokedId);
      }
      const chairSeatObj = locked.council.seats.find((s) => s.seatId === locked.council.chairSeatId)!;
      const chairTokenStatus =
        chairSeatObj.wakeMode === 'byok_api' || chairSeatObj.wakeMode === 'push_runner'
          ? undefined
          : await store.getChairTokenReadiness(locked.council.workspaceId, locked.council.chairSeatId, {
              councilId: locked.council.id,
              requiredVendor: chairSeatObj.vendorVerified && chairSeatObj.vendor !== 'custom' ? chairSeatObj.vendor : null,
            });
      const chairReadiness = assessChairReadiness({ chairSeat: chairSeatObj, allowPaidCloudSeats: Boolean(locked.council.allowPaidCloudSeats), capabilities: locked.value.runtimeCaps, tokenStatus: chairTokenStatus });
      let wakeResults: Awaited<ReturnType<typeof wakes.dispatch>> = [];
      try {
        wakeResults = await wakes.dispatch({
          eventType: 'council.round_opened',
          council: locked.council,
          targetSeats: [locked.council.chairSeatId],
          detail: `Chair recovered (${action}) on ${locked.council.id} (brief_rev=${locked.council.briefRevision}).`,
          idempotencySalt: `chair:${locked.value.recovery.assignmentId}`,
        });
      } catch {
        wakeResults = [];
      }
      void cloudSeats.dispatchForCouncil(locked.council.id).catch(() => {});
      res.json({ council: locked.council, recovery: locked.value.recovery, chairReadiness, wakes: wakeResults });
    } catch (err) {
      const status =
        err instanceof ProtocolError && (err.code === 'FORBIDDEN_WORKSPACE' || err.code === 'ADMIN_REQUIRED')
          ? 403
          : err instanceof ProtocolError && (err.code === 'CONCURRENT_MODIFICATION' || err.code === 'STALE_BRIEF_REVISION')
            ? 409
            : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Recovery failed', code: err instanceof ProtocolError ? err.code : undefined });
    }
  });

  app.post('/api/councils/:id/pause', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const councilId = String(req.params.id);
    try {
      const locked = await mutateAuthorizedCouncilCas(
        user,
        councilId,
        (c) => (c.paused ? 'council.paused' : 'council.resumed'),
        (fresh) => {
          if (fresh.status === 'accepted' || fresh.status === 'killed') {
            throw new ProtocolError('COUNCIL_CLOSED', `Council ${fresh.id} is already ${fresh.status}.`);
          }
          const now = new Date();
          const nowMs = now.getTime();
          if (!fresh.paused) {
            // Retire any assignments that already expired BEFORE the pause begins.
            retireExpiredAssignments(fresh, now);
            fresh.paused = true;
            fresh.pausedAt = now.toISOString();
          } else {
            // Preserve remaining lease time from when the council paused, without reviving already-expired leases.
            const pausedAtMs = Date.parse(fresh.pausedAt ?? fresh.updatedAt);
            fresh.paused = false;
            fresh.pausedAt = null;
            for (const a of fresh.assignments) {
              if (a.status !== 'active' && !(a.status === 'completed' && a.phase === 'critiquing')) continue;
              const existingMs = Date.parse(a.leaseExpiresAt);
              const createdMs = Date.parse(a.createdAt);
              const effectivePauseMs =
                Number.isFinite(pausedAtMs) && Number.isFinite(createdMs)
                  ? Math.max(pausedAtMs, createdMs)
                  : pausedAtMs;
              if (Number.isFinite(effectivePauseMs) && Number.isFinite(existingMs) && existingMs > effectivePauseMs) {
                const remainingMs = existingMs - effectivePauseMs;
                a.leaseExpiresAt = new Date(Math.max(existingMs, nowMs + remainingMs)).toISOString();
              }
            }
            retireExpiredAssignments(fresh, now);
            for (const a of fresh.assignments) {
              if (a.status === 'active') {
                a.cursor = fresh.nextCursor++;
              }
            }
          }
          const prevMs = Date.parse(fresh.updatedAt);
          fresh.updatedAt = new Date(Number.isFinite(prevMs) ? Math.max(nowMs, prevMs + 1) : nowMs).toISOString();
          return fresh.paused;
        },
      );
      if (!locked) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      let wakeResults: Array<{ seatId: string; channel: string; ok: boolean; detail: string }> = [];
      if (!locked.council.paused && locked.council.status !== 'accepted' && locked.council.status !== 'killed') {
        triggerHostedCloudAsync(locked.council);
        const activeSeats = [
          ...new Set(locked.council.assignments.filter((a) => a.status === 'active').map((a) => a.seatId)),
        ];
        if (activeSeats.length > 0) {
          try {
            wakeResults = await wakes.dispatch({
              eventType: 'council.round_opened',
              council: locked.council,
              targetSeats: activeSeats,
              detail: `Council resumed by owner; active ${locked.council.status} turns ready.`,
              idempotencySalt: `resume:${locked.council.updatedAt}`,
            });
          } catch {
            wakeResults = [];
          }
        }
      }
      res.json({ council: locked.council, wakeResults });
    } catch (err) {
      const status = err instanceof ProtocolError && err.code === 'FORBIDDEN_WORKSPACE' ? 403 : 409;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Pause toggle failed' });
    }
  });
}
