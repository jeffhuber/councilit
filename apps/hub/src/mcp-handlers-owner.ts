import {
  MAX_HOSTED_CLOUD_BUDGET_CAP_USD, openThoroughCritiqueRound, ProtocolError,
  recordOrchestratorHandoff, recoverChairAssignment, recoverFailedProposers,
  scanSensitiveData, sha256, type Council, type CreateCouncilInput, type WorkspaceId,
} from '@councilit/shared';
import type { AuthContext } from './auth.js';
import {
  assessChairReadiness, buildChairSeatForSelector,
  type ChairReadinessReport, type WorkspaceRuntimeCapabilities,
} from './byoo.js';
import type { WorkspaceCapabilitiesSnapshot } from './mcp-handlers-read.js';
import { checkRoomScope } from './mcp-scope.js';
import type { CouncilStore } from './store.js';
import type { WakeDispatcher } from './wakes.js';

export interface McpOwnerHandlerContext {
  store: CouncilStore;
  wakes: WakeDispatcher;
  getWorkspaceCapabilities?: (workspaceId: WorkspaceId) => WorkspaceCapabilitiesSnapshot;
  mutateCouncilCas: <T>(
    councilId: string,
    eventType: string,
    actorSeatId: string | ((council: Council) => string),
    mutate: (council: Council) => T,
    resolveConsumeTokenId?: (value: T) => string | undefined,
  ) => Promise<{ council: Council; value: T }>;
  safeDispatchWake: (event: Parameters<WakeDispatcher['dispatch']>[0]) => ReturnType<WakeDispatcher['dispatch']>;
  onHostedCloudTrigger?: (council: Council) => void;
}

export type McpOwnerHandlerResult =
  | { handled: true; payload: unknown }
  | { handled: true; error: { code: number; message: string; data?: Record<string, unknown> } }
  | { handled: false };

function resolveRuntimeCapabilities(ctx: McpOwnerHandlerContext, workspaceId: WorkspaceId): WorkspaceRuntimeCapabilities {
  const cap = ctx.getWorkspaceCapabilities?.(workspaceId) ?? {
    runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
    hostedProviders: { anthropic: false, openai: false, google: false },
    hostedProviderSources: { anthropic: 'none' as const, openai: 'none' as const, google: 'none' as const },
  };
  return {
    runner: cap.runner, hostedProviders: cap.hostedProviders,
    xaiConfigured: cap.xaiConfigured, xaiAutoEnabled: cap.xaiAutoEnabled, xaiModel: cap.xaiModel,
    hasDevinWebhook: Boolean(ctx.wakes.resolveDevinWebhook(workspaceId)),
  };
}

function applyBudgetCapIncrease(council: Council, rawCap: unknown, actionLabel: string): void {
  if (rawCap === undefined) return;
  const reqCap = typeof rawCap === 'number' ? rawCap : Number.NaN;
  if (!council.allowPaidCloudSeats) {
    throw new ProtocolError('PAID_SEATS_NOT_OPTED_IN', `Cannot set budget_cap_usd on ${actionLabel} when allowPaidCloudSeats is false.`);
  }
  if (!Number.isFinite(reqCap) || reqCap <= 0 || reqCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD || reqCap < council.budgetCapUsd) {
    throw new ProtocolError('INVALID_INPUT', `budget_cap_usd must be >= current cap ($${council.budgetCapUsd.toFixed(2)}) and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)}.`);
  }
  council.budgetCapUsd = reqCap;
}

async function computeChairReadiness(
  ctx: McpOwnerHandlerContext,
  council: Council,
  capabilities: WorkspaceRuntimeCapabilities,
): Promise<ChairReadinessReport> {
  const chairSeat = council.seats.find((s) => s.seatId === council.chairSeatId)!;
  const tokenStatus =
    chairSeat.wakeMode === 'byok_api' || chairSeat.wakeMode === 'push_runner'
      ? undefined
      : await ctx.store.getChairTokenReadiness(council.workspaceId, council.chairSeatId, {
          councilId: council.id,
          requiredVendor: chairSeat.vendorVerified && chairSeat.vendor !== 'custom' ? chairSeat.vendor : null,
        });
  return assessChairReadiness({ chairSeat, allowPaidCloudSeats: Boolean(council.allowPaidCloudSeats), capabilities, tokenStatus });
}

export async function handleOwnerControlMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  authCtx: AuthContext,
  ctx: McpOwnerHandlerContext,
): Promise<McpOwnerHandlerResult> {
  if (toolName === 'council_recover') {
    if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can recover a council.');
    const councilId = String(args.council_id ?? '');
    const action = String(args.action ?? '');
    if (action !== 'retry_assignment' && action !== 'reassign_chair' && action !== 'retry_proposers' && action !== 'open_critique') {
      throw new ProtocolError('INVALID_INPUT', 'action must be retry_assignment, reassign_chair, retry_proposers, or open_critique.');
    }
    if (args.expected_brief_revision !== undefined && (!Number.isInteger(args.expected_brief_revision) || Number(args.expected_brief_revision) < 1)) {
      throw new ProtocolError('INVALID_INPUT', 'expected_brief_revision must be a positive integer.');
    }
    const expectedBriefRevision = args.expected_brief_revision as number | undefined;

    if (action === 'open_critique') {
      const outcome = await ctx.mutateCouncilCas(councilId, 'council.critique_opened', authCtx.seatId, (council) => {
        checkRoomScope(authCtx, council, 'owner_control');
        applyBudgetCapIncrease(council, args.budget_cap_usd, 'open_critique');
        return openThoroughCritiqueRound(council, { expectedBriefRevision });
      });
      const wakes = await ctx.safeDispatchWake({
        eventType: 'council.round_opened',
        council: outcome.council,
        targetSeats: outcome.value.criticSeatIds,
        detail: `Opened Round-${outcome.value.round} peer critique for ${outcome.council.id} (${outcome.value.draftHash}).`,
        idempotencySalt: `open_critique:${outcome.value.assignmentIds.join(',')}`,
      });
      ctx.onHostedCloudTrigger?.(outcome.council);
      return { handled: true, payload: { recovered: true, action, ...outcome.value, wakes } };
    }

    if (action === 'retry_proposers') {
      let seatIds: string[] | undefined;
      if (args.seat_ids !== undefined) {
        if (!Array.isArray(args.seat_ids) || args.seat_ids.length === 0 || !args.seat_ids.every((s) => typeof s === 'string' && s.trim().length > 0)) {
          throw new ProtocolError('INVALID_INPUT', 'seat_ids must be a non-empty array of proposer seat IDs.');
        }
        seatIds = args.seat_ids.map((s) => s.trim());
      }
      const outcome = await ctx.mutateCouncilCas(councilId, 'council.proposers_retried', authCtx.seatId, (council) => {
        checkRoomScope(authCtx, council, 'owner_control');
        applyBudgetCapIncrease(council, args.budget_cap_usd, 'retry_proposers');
        return recoverFailedProposers(council, { seatIds, expectedBriefRevision });
      });
      const wakes = await ctx.safeDispatchWake({
        eventType: 'council.round_opened',
        council: outcome.council,
        targetSeats: outcome.value.retriedSeatIds,
        detail: `Retried failed Round 1 proposer(s) [${outcome.value.retriedSeatIds.join(', ')}] on ${outcome.council.id} (brief_rev=${outcome.council.briefRevision}).`,
        idempotencySalt: `retry_proposers:${outcome.value.assignmentIds.join(',')}`,
      });
      ctx.onHostedCloudTrigger?.(outcome.council);
      return { handled: true, payload: { recovered: true, action, ...outcome.value, wakes } };
    }

    const outcome = await ctx.mutateCouncilCas(councilId, 'council.recovered', authCtx.seatId, (council) => {
      checkRoomScope(authCtx, council, 'owner_control');
      const runtimeCaps = resolveRuntimeCapabilities(ctx, council.workspaceId);
      let newChairSeat: CreateCouncilInput['seats'][number] | undefined;
      const allowPaid = Boolean(council.allowPaidCloudSeats) || args.allow_paid_cloud_seats === true;
      if (action === 'reassign_chair') {
        if (typeof args.chair !== 'string' || !args.chair.trim()) {
          throw new ProtocolError('INVALID_INPUT', 'reassign_chair requires a non-empty chair selector.');
        }
        newChairSeat = buildChairSeatForSelector({ chair: args.chair, allowPaidCloudSeats: allowPaid, capabilities: runtimeCaps });
        if (!authCtx.isGlobalAdmin && newChairSeat.wakeMode !== 'byok_api' && newChairSeat.wakeMode !== 'push_runner') {
          newChairSeat = { ...newChairSeat, vendorVerified: false };
        }
        if (newChairSeat.wakeMode === 'byok_api') {
          const requestedCap = typeof args.budget_cap_usd === 'number' ? args.budget_cap_usd : undefined;
          const effectiveCap = requestedCap !== undefined ? requestedCap : council.budgetCapUsd;
          if (!Number.isFinite(effectiveCap) || effectiveCap <= 0 || effectiveCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD) {
            throw new ProtocolError('BUDGET_CAP_REQUIRED', `Enabling hub-chair on a $0 council requires explicit budget_cap_usd (> 0 and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD}).`);
          }
          council.allowPaidCloudSeats = true;
          council.budgetCapUsd = effectiveCap;
        }
      } else {
        applyBudgetCapIncrease(council, args.budget_cap_usd, 'retry_assignment');
      }
      const rec = recoverChairAssignment(council, { action, newChairSeat, expectedBriefRevision });
      return { rec, runtimeCaps };
    });
    for (const revokedId of outcome.value.rec.revokedAssignmentIds) {
      await ctx.store.revokeTokensByAssignment(revokedId);
    }
    const chairReadiness = await computeChairReadiness(ctx, outcome.council, outcome.value.runtimeCaps);
    const wakes = await ctx.safeDispatchWake({
      eventType: 'council.round_opened',
      council: outcome.council,
      targetSeats: [outcome.council.chairSeatId],
      detail: `Chair recovered (${action}) on ${outcome.council.id} (brief_rev=${outcome.council.briefRevision}).`,
      idempotencySalt: `chair:${outcome.value.rec.assignmentId}`,
    });
    ctx.onHostedCloudTrigger?.(outcome.council);
    return { handled: true, payload: { recovered: true, ...outcome.value.rec, chairReadiness, wakes } };
  }

  if (toolName === 'council_handoff') {
    if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can submit an orchestrator-to-Chair handoff.');
    if (authCtx.assignmentId) throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens cannot submit orchestrator handoffs.');
    const councilId = String(args.council_id ?? '');
    const strList = (v: unknown, label: string): string[] | undefined => {
      if (v === undefined) return undefined;
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
        throw new ProtocolError('INVALID_INPUT', `${label} must be an array of strings.`);
      }
      return v;
    };
    if (typeof args.idempotency_key !== 'string' || !args.idempotency_key.trim()) {
      throw new ProtocolError('INVALID_INPUT', 'idempotency_key must be a non-empty string.');
    }
    if (typeof args.preliminary_synthesis !== 'string' || !args.preliminary_synthesis.trim()) {
      throw new ProtocolError('INVALID_INPUT', 'preliminary_synthesis must be a non-empty string.');
    }
    if (!Number.isInteger(args.expected_brief_revision) || Number(args.expected_brief_revision) < 1) {
      throw new ProtocolError('INVALID_INPUT', 'expected_brief_revision must be a positive integer.');
    }
    if (args.recommended_next_action !== undefined && typeof args.recommended_next_action !== 'string') {
      throw new ProtocolError('INVALID_INPUT', 'recommended_next_action must be a string.');
    }
    if (args.source_orchestrator !== undefined && typeof args.source_orchestrator !== 'string') {
      throw new ProtocolError('INVALID_INPUT', 'source_orchestrator must be a string.');
    }
    const disagreements = strList(args.disagreements, 'disagreements');
    const externalCritiques = strList(args.external_critiques, 'external_critiques');
    const scanStrings = [
      args.idempotency_key,
      args.preliminary_synthesis,
      ...(disagreements ?? []),
      ...(externalCritiques ?? []),
      ...(typeof args.recommended_next_action === 'string' ? [args.recommended_next_action] : []),
      ...(typeof args.source_orchestrator === 'string' ? [args.source_orchestrator] : []),
    ];
    const hits = scanStrings.flatMap((t) => scanSensitiveData(t).map((m) => `${m.label} (${m.preview})`));
    if (hits.length > 0) {
      const expectedHash = `sha256:${sha256(JSON.stringify(scanStrings))}`;
      const providedHash = typeof args.acknowledgment_hash === 'string' ? args.acknowledgment_hash.trim() : '';
      if (providedHash !== expectedHash) {
        return {
          handled: true,
          error: {
            code: -32000,
            message: `Sensitive credentials or PII detected in handoff (${hits.join(', ')}). Redact or resend with acknowledgment_hash="${expectedHash}".`,
            data: { code: 'SENSITIVE_DATA_DETECTED', acknowledgmentHash: expectedHash },
          },
        };
      }
    }
    const outcome = await ctx.mutateCouncilCas(councilId, 'council.handoff', authCtx.seatId, (council) => {
      checkRoomScope(authCtx, council, 'owner_control');
      return recordOrchestratorHandoff(council, {
        idempotencyKey: args.idempotency_key as string,
        expectedBriefRevision: args.expected_brief_revision as number,
        submittedBy: authCtx.seatId,
        preliminarySynthesis: args.preliminary_synthesis as string,
        disagreements,
        externalCritiques,
        recommendedNextAction: args.recommended_next_action as string | undefined,
        sourceOrchestrator: args.source_orchestrator as string | undefined,
      });
    });
    for (const revokedId of outcome.value.revokedAssignmentIds) {
      await ctx.store.revokeTokensByAssignment(revokedId);
    }
    const runtimeCaps = resolveRuntimeCapabilities(ctx, outcome.council.workspaceId);
    const chairReadiness = await computeChairReadiness(ctx, outcome.council, runtimeCaps);
    const wakes =
      !outcome.value.deduplicated && outcome.value.woken
        ? await ctx.safeDispatchWake({
            eventType: 'council.round_opened',
            council: outcome.council,
            targetSeats: [outcome.council.chairSeatId],
            detail: `Orchestrator handoff ${outcome.value.handoff.id} ready for Chair review on ${outcome.council.id}.`,
            idempotencySalt: `handoff:${outcome.value.handoff.id}`,
          })
        : [];
    if (!outcome.value.deduplicated && outcome.value.woken) ctx.onHostedCloudTrigger?.(outcome.council);
    return {
      handled: true,
      payload: {
        handoff: outcome.value.handoff,
        deduplicated: outcome.value.deduplicated,
        chairSeatId: outcome.council.chairSeatId,
        chairReadiness,
        wakes,
      },
    };
  }

  return { handled: false };
}
