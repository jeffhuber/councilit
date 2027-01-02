import {
  assertWithinBudget, isAssignmentCurrentlyActive, normalizeVendor, recordSeatCost, retireExpiredAssignments,
  submitContribution, type Assignment, type Council, type SeatConfig, type SeatLimitation,
} from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';
import type { HostedCallClaimResult, HostedMutateCasFn } from './cloud-seats-calls.js';
import type { HostedEffectiveModels } from './cloud-seats-chair.js';
import { appendClaimRelease, estimateMaxCallCostUsd, parseCriticJson } from './cloud-seats-helpers.js';
import { buildHostedCriticRepairPrompt } from './cloud-seats-prompts.js';
import {
  classifyProviderLimitation, isWebGroundingAllowed, recordSeatEvidenceDelivery, type SeatEvidenceDeliveryRecord,
} from './cloud-seats-schemas.js';
import type { LlmCallResult, NativeDocumentPart, VisionImagePart } from './providers/types.js';

type ParsedCriticOutput = Extract<ReturnType<typeof parseCriticJson>, { ok: true }>;

export interface HostedEligibleCritic {
  assignment: Assignment;
  seat: SeatConfig;
  sys: string;
  usr: string;
  images: VisionImagePart[];
  documents: NativeDocumentPart[];
  delivery: SeatEvidenceDeliveryRecord;
  claimKey: string;
}

export interface HostedCritiqueWaveDeps {
  getModelForVendor: (vendor: string, effectiveModels?: HostedEffectiveModels) => string;
  claimHostedCall: (
    councilId: string, seatId: string, claimKey: string, reserveCostUsd: number, validateFresh: (fresh: Council) => boolean,
  ) => Promise<HostedCallClaimResult>;
  callProvider: (
    vendor: string, systemPrompt: string, userPrompt: string, mode: 'critic', images: VisionImagePart[],
    isDesign: boolean, useWebSearch: boolean, effectiveModels: HostedEffectiveModels, thorough: boolean, documents: NativeDocumentPart[],
  ) => Promise<LlmCallResult>;
  maybeRunEvidenceZoomFollowUp: (params: {
    councilId: string; snapshot: Council; seat: SeatConfig; mode: 'critic'; sys: string; usr: string; outTokens: number;
    isDesign: boolean; effectiveModels: HostedEffectiveModels; cachedFiles: StoredAttachmentFile[]; claimKey: string;
    activeClaimKey: string | undefined; incurredCostUsd: number; initialLlm: LlmCallResult; initialParsed: ParsedCriticOutput;
    parseOutput: (rawText: string) => ReturnType<typeof parseCriticJson>; validateFresh: (fresh: Council) => boolean;
  }) => Promise<{ llm: LlmCallResult; parsed: ParsedCriticOutput; incurredCostUsd: number; activeClaimKey: string | undefined; paused?: boolean; unresolvedZoom?: boolean }>;
  mutateCas: HostedMutateCasFn;
  recordTrace: (
    councilId: string, seatId: string, eventType: string, detail: string,
    incurredCostUsd?: number, releaseClaimKey?: string, retryableRelease?: boolean, limitation?: SeatLimitation,
  ) => Promise<void>;
  onAutoUnsealed?: (council: Council) => Promise<void>;
  maxCritiqueRounds: number;
}

export interface HostedCritiqueWaveRequest {
  councilId: string;
  snapshot: Council;
  latestDraft: Council['drafts'][number];
  isDesign: boolean;
  isThorough: boolean;
  criticOutTokens: number;
  useWebSearch: boolean;
  effectiveModels: HostedEffectiveModels;
  cachedFiles: StoredAttachmentFile[];
  eligible: HostedEligibleCritic[];
  initialFailedAssignmentIds: string[];
  hasDeferred: boolean;
}

export async function executeHostedCritiquesWave(
  deps: HostedCritiqueWaveDeps,
  req: HostedCritiqueWaveRequest,
): Promise<{ progressed: boolean; hasDeferred: boolean }> {
  const {
    councilId, snapshot, latestDraft, isDesign, isThorough, criticOutTokens,
    useWebSearch, effectiveModels, cachedFiles, eligible, hasDeferred,
  } = req;
  const failedAssignmentIds = [...req.initialFailedAssignmentIds];

  const isFreshCritic = (assignmentId: string, checkWebSearch: boolean) => (fresh: Council): boolean => {
    if (
      fresh.status !== 'critiquing' ||
      fresh.briefRevision !== snapshot.briefRevision ||
      fresh.round > deps.maxCritiqueRounds ||
      (checkWebSearch && useWebSearch && !isWebGroundingAllowed(fresh))
    ) {
      return false;
    }
    const curDraft = fresh.drafts[fresh.drafts.length - 1];
    if (!curDraft || curDraft.draftHash !== latestDraft.draftHash) return false;
    const liveAsgn = fresh.assignments.find((a) => a.id === assignmentId);
    return Boolean(liveAsgn && liveAsgn.phase === 'critiquing' && isAssignmentCurrentlyActive(fresh, liveAsgn));
  };

  let ranCritics = 0;
  let chairReadyCouncil: Council | null = null;
  const results = await Promise.allSettled(
    eligible.map(async ({ assignment, seat, sys, usr, images, documents, delivery, claimKey }): Promise<'posted' | 'skipped_state' | 'failed'> => {
      let activeClaimKey: string | undefined = claimKey;
      let incurredCostUsd = 0;
      let calledProvider = false;
      try {
        const started = Date.now();
        calledProvider = true;
        let llm = await deps.callProvider(seat.vendor, sys, usr, 'critic', images, isDesign, useWebSearch, effectiveModels, isThorough, documents);
        incurredCostUsd = llm.costUsd;
        const stripAnthropicCites = normalizeVendor(seat.vendor) === 'anthropic';
        let parsedCrit = parseCriticJson(llm.text, stripAnthropicCites);

        if (!parsedCrit.ok) {
          await deps.recordTrace(
            councilId, seat.seatId, 'council.hosted_critic_retry',
            `Retrying hosted critic once after invalid JSON: ${parsedCrit.error}`, incurredCostUsd, activeClaimKey,
          );
          incurredCostUsd = 0;
          activeClaimKey = undefined;
          const retryUsr = buildHostedCriticRepairPrompt(usr, parsedCrit.error);
          const retryMaxCost = estimateMaxCallCostUsd(
            seat.vendor, deps.getModelForVendor(seat.vendor, effectiveModels), sys, retryUsr,
            criticOutTokens, images.length, useWebSearch, isThorough, documents,
          );
          const retryClaimKey = `${claimKey}:retry1`;
          const retryClaim = await deps.claimHostedCall(councilId, seat.seatId, retryClaimKey, retryMaxCost, isFreshCritic(assignment.id, true));
          if (retryClaim.claimed) {
            activeClaimKey = retryClaimKey;
            llm = await deps.callProvider(seat.vendor, sys, retryUsr, 'critic', images, isDesign, useWebSearch, effectiveModels, isThorough, documents);
            incurredCostUsd = llm.costUsd;
            parsedCrit = parseCriticJson(llm.text, stripAnthropicCites);
          } else if (retryClaim.error && /paused/i.test(retryClaim.error)) {
            return 'skipped_state';
          }
        }

        if (!parsedCrit.ok) {
          await deps.recordTrace(councilId, seat.seatId, 'council.hosted_seat_error', parsedCrit.error, incurredCostUsd, activeClaimKey);
          return 'failed';
        }
        const zoomCrit = await deps.maybeRunEvidenceZoomFollowUp({
          councilId, snapshot, seat, mode: 'critic', sys, usr, outTokens: criticOutTokens, isDesign,
          effectiveModels, cachedFiles, claimKey, activeClaimKey, incurredCostUsd, initialLlm: llm, initialParsed: parsedCrit,
          parseOutput: (rawText) => parseCriticJson(rawText, stripAnthropicCites),
          validateFresh: isFreshCritic(assignment.id, false),
        });
        if (zoomCrit.paused) return 'skipped_state';
        ({ llm, parsed: parsedCrit, incurredCostUsd, activeClaimKey } = zoomCrit);
        const { summary, body, signOff, findings } = parsedCrit;
        const hasBlocking = findings.some((f) => f.severity === 'P0' || f.severity === 'P1');
        const kind: 'critique' | 'sign_off' = signOff && !zoomCrit.unresolvedZoom && !hasBlocking && findings.length === 0 ? 'sign_off' : 'critique';
        const latencyMs = Date.now() - started;

        let submitErr: unknown = null;
        let transitionedChair: Council | null = null;
        const outcome = await deps.mutateCas<'posted' | 'skipped_state' | 'failed'>(councilId, 'council.hosted_critique', seat.seatId, (fresh) => {
          transitionedChair = null;
          const curDraft = fresh.drafts[fresh.drafts.length - 1];
          if (
            fresh.paused ||
            fresh.status !== 'critiquing' ||
            fresh.briefRevision !== snapshot.briefRevision ||
            fresh.round > deps.maxCritiqueRounds ||
            curDraft?.draftHash !== latestDraft.draftHash
          ) {
            recordSeatCost(fresh, seat.seatId, incurredCostUsd);
            if (activeClaimKey) appendClaimRelease(fresh, councilId, seat.seatId, activeClaimKey, fresh.paused);
            return { persist: true, value: 'skipped_state' };
          }
          const seatRef = fresh.seats.find((s) => s.seatId === seat.seatId);
          if (seatRef) {
            seatRef.modelId = llm.modelId;
            seatRef.vendorVerified = true;
          }
          if (fresh.seatMetrics[seat.seatId]) fresh.seatMetrics[seat.seatId].modelId = llm.modelId;
          try {
            assertWithinBudget(fresh, incurredCostUsd);
            const liveAsgn = fresh.assignments.find((a) => a.id === assignment.id);
            if (liveAsgn?.status === 'active') recordSeatEvidenceDelivery(fresh, seat.seatId, delivery);
            const subRes = submitContribution(fresh, {
              seatId: seat.seatId,
              assignmentId: assignment.id,
              expectedBriefRevision: snapshot.briefRevision,
              expectedDraftHash: latestDraft.draftHash,
              kind,
              summary,
              body,
              findings: kind === 'sign_off' ? [] : findings,
              latencyMs,
              costUsd: incurredCostUsd,
              vendorVerified: true,
            });
            if (activeClaimKey) appendClaimRelease(fresh, councilId, seat.seatId, activeClaimKey);
            if ((fresh.status as Council['status']) === 'revising' || (fresh.status as Council['status']) === 'degraded') {
              transitionedChair = structuredClone(fresh);
            }
            if (!subRes.accepted) return { persist: true, value: 'failed' };
            return { persist: true, value: 'posted' };
          } catch (err) {
            submitErr = err;
            return { persist: false, value: 'skipped_state' };
          }
        });
        if (submitErr) {
          await deps.recordTrace(
            councilId, seat.seatId, 'council.hosted_seat_error',
            `Hosted critic submission failed: ${submitErr instanceof Error ? submitErr.message : String(submitErr)}`,
            incurredCostUsd, activeClaimKey,
          );
          return 'failed';
        }
        if ((outcome === 'posted' || outcome === 'failed') && transitionedChair) {
          chairReadyCouncil = transitionedChair;
        }
        return outcome ?? 'skipped_state';
      } catch (err) {
        // Retain reservation headroom on ambiguous provider failures (timeouts/5xx/network) where tokens may have been billed.
        const msg = err instanceof Error ? err.message : String(err);
        const isDefinitePreBillError = !calledProvider || /not configured|HTTP 4(0[0134]|13|15|22)/i.test(msg);
        const limCode = classifyProviderLimitation(msg);
        const limitation: SeatLimitation | undefined = limCode
          ? {
              seatId: seat.seatId,
              vendor: seat.vendor,
              code: limCode,
              disposition: 'declined_participation',
              attachmentIds: [...delivery.deliveredDirectly, ...delivery.deliveredViaContactSheet],
              message: msg.slice(0, 220),
              briefRevision: snapshot.briefRevision,
              manifestRevision: delivery.manifestRevision,
              recordedAt: new Date().toISOString(),
            }
          : undefined;
        await deps.recordTrace(
          councilId, seat.seatId, 'council.hosted_seat_error', `Hosted critic failed: ${msg}`,
          incurredCostUsd, incurredCostUsd > 0 || isDefinitePreBillError ? activeClaimKey : undefined, false, limitation,
        );
        return 'failed';
      }
    }),
  );

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === 'fulfilled' && r.value === 'posted') ranCritics += 1;
    else if (r.status === 'rejected' || r.value === 'failed') failedAssignmentIds.push(eligible[i].assignment.id);
  }
  let closedFailedCritiques = false;
  if (failedAssignmentIds.length > 0) {
    const failedSet = new Set(failedAssignmentIds);
    // Mark failed hosted critic assignments timed_out and let Protocol Keeper (retireExpiredAssignments -> evaluateGate) close the round cleanly.
    let degradedChair: Council | null = null;
    const closed = await deps.mutateCas(councilId, 'council.critique_failed', 'system', (fresh) => {
      degradedChair = null;
      const curDraft = fresh.drafts[fresh.drafts.length - 1];
      if (fresh.paused || fresh.briefRevision !== snapshot.briefRevision || curDraft?.draftHash !== latestDraft.draftHash) {
        return { persist: false, value: false };
      }
      let mutated = false;
      for (const a of fresh.assignments) {
        if (failedSet.has(a.id) && a.status === 'active') {
          a.status = 'timed_out';
          if (fresh.seatMetrics[a.seatId]) fresh.seatMetrics[a.seatId].timedOut = true;
          mutated = true;
        }
      }
      if (retireExpiredAssignments(fresh)) mutated = true;
      if ((fresh.status as Council['status']) === 'revising' || (fresh.status as Council['status']) === 'degraded') {
        degradedChair = structuredClone(fresh);
      }
      return { persist: mutated, value: mutated };
    });
    if (closed) {
      closedFailedCritiques = true;
      if (degradedChair) chairReadyCouncil = degradedChair;
    }
  }
  if (chairReadyCouncil) {
    const ready: Council = chairReadyCouncil;
    const chairSeat = ready.seats.find((s) => s.seatId === ready.chairSeatId);
    if (chairSeat && chairSeat.wakeMode !== 'byok_api' && deps.onAutoUnsealed) {
      await deps.onAutoUnsealed(ready).catch(() => undefined);
    }
  }
  return {
    progressed: ranCritics > 0 || closedFailedCritiques || Boolean(chairReadyCouncil),
    hasDeferred,
  };
}
