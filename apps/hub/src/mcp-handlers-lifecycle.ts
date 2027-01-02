import {
  acceptDraft, askOwner, closeBlindRound, isAssignmentCurrentlyActive,
  normalizeVendor, proposeDraft, ProtocolError, scanSensitiveData, steerCouncil,
  type Council, type DispositionInput,
} from '@councilit/shared';
import type { AuthContext } from './auth.js';
import { buildDecisionRef } from './byoo.js';
import {
  assertSeatVendorMatches, checkRoomScope, requiresVendorAttestation,
  resolvePostSeat, upgradeLegacyCustomSeatWithRollback,
} from './mcp-scope.js';
import type { WakeDispatcher } from './wakes.js';

export interface McpLifecycleHandlerContext {
  publicBaseUrl: string;
  warRoomBaseUrl?: string;
  mutateCouncilCas: <T>(
    councilId: string,
    eventType: string,
    actorSeatId: string | ((council: Council) => string),
    mutate: (council: Council) => T,
    resolveConsumeTokenId?: (value: T) => string | undefined,
  ) => Promise<{ council: Council; value: T }>;
  safeDispatchWake: (event: Parameters<WakeDispatcher['dispatch']>[0]) => ReturnType<WakeDispatcher['dispatch']>;
  onHostedCloudTrigger?: (council: Council) => void;
  onAcceptedRubricTrigger?: (council: Council) => void;
}

export type McpLifecycleHandlerResult =
  | { handled: true; payload: unknown }
  | { handled: false };

export async function handleLifecycleMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  authCtx: AuthContext,
  ctx: McpLifecycleHandlerContext,
): Promise<McpLifecycleHandlerResult> {
  if (toolName === 'council_propose_draft') {
    if (authCtx.assignmentId && !authCtx.scopes.includes('council:chair')) {
      throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens are restricted to read and council_post.');
    }
    const councilId = String(args.council_id ?? '');
    const outcome = await ctx.mutateCouncilCas(councilId, 'council.draft_proposed', authCtx.seatId, (council) => {
      checkRoomScope(authCtx, council);
      if (authCtx.assignmentId) {
        const providedAsgn = typeof args.assignment_id === 'string' ? args.assignment_id.trim() : '';
        const bound = council.assignments.find((a) => a.id === authCtx.assignmentId && a.seatId === council.chairSeatId);
        const phaseOk = bound && (bound.phase === 'synthesizing' || bound.phase === 'revising') && (bound.phase === council.status || council.status === 'degraded');
        if (authCtx.seatId !== council.chairSeatId || !providedAsgn || providedAsgn !== authCtx.assignmentId || !phaseOk || bound.briefRevision !== council.briefRevision || !isAssignmentCurrentlyActive(council, bound)) {
          throw new ProtocolError('FORBIDDEN_ASSIGNMENT', `Ephemeral Chair turn token requires active matching Chair assignment '${authCtx.assignmentId}'.`);
        }
      }
      assertSeatVendorMatches(council, authCtx);
      const effectiveChairId = authCtx.isGlobalAdmin ? council.chairSeatId : authCtx.seatId;
      const rollbackChairUpgrade =
        effectiveChairId === council.chairSeatId ? upgradeLegacyCustomSeatWithRollback(council, authCtx) : null;

      const chairSeat = council.seats.find((s) => s.seatId === council.chairSeatId);
      const normChairVendor = normalizeVendor(authCtx.vendor);
      const expectedBriefRev = Number(args.expected_brief_revision);
      const chairTokenAttestsVendor = !requiresVendorAttestation(authCtx) || authCtx.scopes.includes('council:vendor_verified');
      const chairOllamaModelAttested =
        normChairVendor !== 'ollama' ||
        (Boolean(chairSeat) &&
          authCtx.modelId.trim().toLowerCase() === chairSeat!.modelId.trim().toLowerCase() &&
          !['', 'vendor-managed', 'default'].includes(authCtx.modelId.trim().toLowerCase()));
      const chairVendorVerified =
        Boolean(chairSeat) &&
        !authCtx.isGlobalAdmin &&
        chairTokenAttestsVendor &&
        chairOllamaModelAttested &&
        normChairVendor !== 'custom' &&
        normalizeVendor(chairSeat!.vendor) === normChairVendor;

      if (typeof args.markdown !== 'string' || typeof args.what_could_change !== 'string' || typeof args.version_note !== 'string') {
        throw new ProtocolError('INVALID_DRAFT_CONTENT', 'Draft markdown, what_could_change, and version_note must be strings.');
      }

      if (args.open_critique_round !== undefined && typeof args.open_critique_round !== 'boolean') {
        throw new ProtocolError('INVALID_OPEN_CRITIQUE_ROUND', 'open_critique_round must be a boolean.');
      }
      if (args.artifact_html !== undefined && typeof args.artifact_html !== 'string') {
        throw new ProtocolError('INVALID_ARTIFACT_HTML', 'artifact_html must be a string when provided.');
      }

      try {
        return proposeDraft(council, {
          chairSeatId: effectiveChairId,
          chairVendorVerified,
          assignmentId: args.assignment_id ? String(args.assignment_id) : undefined,
          expectedBriefRevision: expectedBriefRev,
          expectedDraftHash:
            args.expected_draft_hash === undefined
              ? undefined
              : args.expected_draft_hash === null
                ? null
                : String(args.expected_draft_hash),
          markdown: args.markdown,
          ...(typeof args.artifact_html === 'string' && args.artifact_html.trim() ? { artifactHtml: args.artifact_html } : {}),
          whatCouldChange: args.what_could_change,
          versionNote: args.version_note,
          dispositions: Array.isArray(args.dispositions) ? (args.dispositions as DispositionInput[]) : undefined,
          gateOutcomeHint: args.gate_outcome_hint as 'ready_to_accept' | 'needs_evidence' | 'needs_preference' | undefined,
          openCritiqueRound:
            args.open_critique_round !== undefined
              ? args.open_critique_round
              : council.deliberationDepth === 'thorough' && council.round < Math.min(council.maxRounds, 2),
        });
      } catch (err) {
        rollbackChairUpgrade?.();
        throw err;
      }
    },
    () => (authCtx.assignmentId && authCtx.tokenId ? authCtx.tokenId : undefined),
    );
    const activeTurnSeats = [
      ...new Set(
        outcome.council.assignments
          .filter((a) => a.draftHash === outcome.value.draftHash && isAssignmentCurrentlyActive(outcome.council, a))
          .map((a) => a.seatId),
      ),
    ];
    const wakeDispatches: Array<Promise<unknown>> = [];
    if (activeTurnSeats.length > 0) {
      wakeDispatches.push(
        ctx.safeDispatchWake({
          eventType: 'council.round_opened',
          council: outcome.council,
          targetSeats: activeTurnSeats,
          detail:
            outcome.council.status === 'critiquing'
              ? `Draft v${outcome.value.version} (${outcome.value.draftHash}) opened critique round ${outcome.council.round}.`
              : `Draft v${outcome.value.version} (${outcome.value.draftHash}) requires chair revision (${outcome.council.status}).`,
          idempotencySalt: `draft_turn:v${outcome.value.version}:${outcome.value.draftHash}`,
        }),
      );
    }
    wakeDispatches.push(
      ctx.safeDispatchWake({
        eventType: 'council.draft_ready',
        council: outcome.council,
        targetSeats: activeTurnSeats.length > 0 ? [] : undefined,
        detail: `Draft v${outcome.value.version} (${outcome.value.draftHash}) ready: ${outcome.value.versionNote}`,
        idempotencySalt: `draft:v${outcome.value.version}:${outcome.value.draftHash}`,
      }),
    );
    await Promise.all(wakeDispatches);
    if (outcome.council.status === 'critiquing') {
      ctx.onHostedCloudTrigger?.(outcome.council);
    }
    return { handled: true, payload: { draft: outcome.value, status: outcome.council.status } };
  }

  if (toolName === 'council_ask_owner') {
    if (authCtx.assignmentId) {
      throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens are restricted to read and council_post.');
    }
    const councilId = String(args.council_id ?? '');
    const outcome = await ctx.mutateCouncilCas(
      councilId,
      'council.owner_asked',
      (c) => resolvePostSeat(c, authCtx).seatId,
      (council) => {
        checkRoomScope(authCtx, council, 'post');
        const { seatId: effectiveSeatId } = resolvePostSeat(council, authCtx);
        return askOwner(
          council,
          effectiveSeatId,
          String(args.question ?? ''),
          (args.action_type as 'decision' | 'approval' | 'clarification' | 'external_action_proposal') ?? 'decision',
        );
      },
    );
    return { handled: true, payload: { queued: outcome.value } };
  }

  if (toolName === 'council_steer') {
    if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can steer a council.');
    const councilId = String(args.council_id ?? '');
    const outcome = await ctx.mutateCouncilCas(councilId, 'council.steered', authCtx.seatId, (council) => {
      checkRoomScope(authCtx, council, 'owner_control');
      if (args.expected_brief_revision !== undefined) {
        if (!Number.isInteger(args.expected_brief_revision) || Number(args.expected_brief_revision) < 1) {
          throw new ProtocolError('INVALID_INPUT', 'expected_brief_revision must be a positive integer.');
        }
        if (args.expected_brief_revision !== council.briefRevision) {
          throw new ProtocolError(
            'STALE_BRIEF_REVISION',
            `Steer targeted brief_revision ${args.expected_brief_revision}, but current is ${council.briefRevision}.`,
          );
        }
      }
      const msg = String(args.message ?? '');
      if (args.acknowledge_sensitive_data !== true) {
        const matches = scanSensitiveData(msg).map((m) => `${m.label} (${m.preview})`);
        if (matches.length > 0) {
          throw new ProtocolError(
            'SENSITIVE_DATA_DETECTED',
            `Sensitive credentials or PII detected in steer (${matches.join(', ')}). Redact or pass acknowledge_sensitive_data=true.`,
          );
        }
      }
      return steerCouncil(council, authCtx.seatId, msg, {
        targetSeatId: args.target_seat_id ? String(args.target_seat_id) : undefined,
      });
    });
    if (outcome.council.status !== 'briefed') {
      await ctx.safeDispatchWake({
        eventType: 'council.steered',
        council: outcome.council,
        targetSeats:
          outcome.council.status === 'round1_blind'
            ? [...new Set(outcome.council.assignments.filter((a) => a.status === 'active').map((a) => a.seatId))]
            : args.target_seat_id
              ? [...new Set([String(args.target_seat_id), outcome.council.chairSeatId])]
              : undefined,
        detail: `Owner steer (brief_rev=${outcome.value.briefRevision}): ${String(args.message ?? '')}`,
      });
      ctx.onHostedCloudTrigger?.(outcome.council);
    }
    return { handled: true, payload: outcome.value };
  }

  if (toolName === 'council_accept') {
    if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can accept a draft.');
    const councilId = String(args.council_id ?? '');
    const outcome = await ctx.mutateCouncilCas(councilId, 'council.accepted', authCtx.seatId, (council) => {
      checkRoomScope(authCtx, council, 'owner_control');
      return acceptDraft(council, authCtx.seatId, String(args.draft_hash ?? ''));
    });
    ctx.onAcceptedRubricTrigger?.(outcome.council);
    const warRoomOrigin = (ctx.warRoomBaseUrl ?? ctx.publicBaseUrl).replace(/\/+$/, '');
    return {
      handled: true,
      payload: {
        accepted: outcome.value,
        warRoomUrl: `${warRoomOrigin}/?council=${encodeURIComponent(outcome.council.id)}`,
        decisionRef: buildDecisionRef(outcome.council),
      },
    };
  }

  if (toolName === 'council_unseal') {
    if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can force-unseal a round.');
    const councilId = String(args.council_id ?? '');
    const outcome = await ctx.mutateCouncilCas(councilId, 'council.unsealed', authCtx.seatId, (council) => {
      checkRoomScope(authCtx, council, 'owner_control');
      return closeBlindRound(council);
    });
    const wakes = await ctx.safeDispatchWake({
      eventType: 'council.round_opened',
      council: outcome.council,
      targetSeats: [outcome.council.chairSeatId],
      detail: `Round 1 unsealed (${outcome.value.unsealedCount} proposals, ${outcome.value.distinctVendors} vendors). Synthesize Draft v1.`,
      idempotencySalt: `chair:${outcome.value.chairAssignmentId}`,
    });
    return { handled: true, payload: { unseal: outcome.value, wakes } };
  }

  return { handled: false };
}
