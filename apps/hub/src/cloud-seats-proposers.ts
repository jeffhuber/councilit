import {
  assertWithinBudget, isAssignmentCurrentlyActive, normalizeVendor, recordSeatCost, retireExpiredAssignments,
  submitContribution, type Assignment, type Council, type SeatConfig, type SeatLimitation,
} from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';
import type { HostedCallClaimResult, HostedMutateCasFn } from './cloud-seats-calls.js';
import type { HostedEffectiveModels } from './cloud-seats-chair.js';
import { appendClaimRelease, estimateMaxCallCostUsd, parseProposerJson } from './cloud-seats-helpers.js';
import type { LoadedSeatAttachments } from './cloud-seats-media.js';
import { buildHostedProposerPrompts, buildHostedProposerRepairPrompt } from './cloud-seats-prompts.js';
import {
  classifyProviderLimitation, isWebGroundingAllowed, recordSeatEvidenceDelivery, type SeatEvidenceDeliveryRecord,
} from './cloud-seats-schemas.js';
import type { LlmCallResult, NativeDocumentPart, VisionImagePart } from './providers/types.js';

type ParsedProposerOutput = Extract<ReturnType<typeof parseProposerJson>, { ok: true }>;
export type HostedActiveProposer = { assignment: Assignment; seat: SeatConfig };
type HostedEligibleProposer = HostedActiveProposer & {
  sys: string; usr: string; images: VisionImagePart[]; documents: NativeDocumentPart[];
  delivery: SeatEvidenceDeliveryRecord; claimKey: string;
};

export interface HostedProposerWaveDeps {
  loadAttachmentsForSeat: (council: Council, seatId: string, vendor: string, cachedFiles?: StoredAttachmentFile[]) => Promise<LoadedSeatAttachments>;
  getModelForVendor: (vendor: string, effectiveModels?: HostedEffectiveModels) => string;
  claimHostedCall: (councilId: string, seatId: string, claimKey: string, reserveCostUsd: number, validateFresh: (fresh: Council) => boolean) => Promise<HostedCallClaimResult>;
  callProvider: (
    vendor: string, systemPrompt: string, userPrompt: string, mode: 'proposer', images: VisionImagePart[],
    isDesign: boolean, useWebSearch: boolean, effectiveModels: HostedEffectiveModels, thorough: boolean,
    documents: NativeDocumentPart[], maxOutputTokensOverride?: number,
  ) => Promise<LlmCallResult>;
  maybeRunEvidenceZoomFollowUp: (params: {
    councilId: string; snapshot: Council; seat: SeatConfig; mode: 'proposer'; sys: string; usr: string; outTokens: number;
    isDesign: boolean; effectiveModels: HostedEffectiveModels; cachedFiles: StoredAttachmentFile[]; claimKey: string;
    activeClaimKey: string | undefined; incurredCostUsd: number; initialLlm: LlmCallResult; initialParsed: ParsedProposerOutput;
    parseOutput: (rawText: string) => ReturnType<typeof parseProposerJson>; validateFresh: (fresh: Council) => boolean;
  }) => Promise<{ llm: LlmCallResult; parsed: ParsedProposerOutput; incurredCostUsd: number; activeClaimKey: string | undefined; paused?: boolean; unresolvedZoom?: boolean }>;
  mutateCas: HostedMutateCasFn;
  recordTrace: (
    councilId: string, seatId: string, eventType: string, detail: string,
    incurredCostUsd?: number, releaseClaimKey?: string, retryableRelease?: boolean, limitation?: SeatLimitation,
  ) => Promise<void>;
}

export interface HostedProposerWaveRequest {
  councilId: string; snapshot: Council; activeHosted: HostedActiveProposer[];
  isDesign: boolean; isThorough: boolean; proposerOutTokens: number;
  useWebSearch: boolean; effectiveModels: HostedEffectiveModels; cachedFiles: StoredAttachmentFile[];
}

export async function executeHostedProposersWave(
  deps: HostedProposerWaveDeps,
  req: HostedProposerWaveRequest,
): Promise<{ ranProposers: number; autoUnsealedCouncil: Council | null }> {
  const {
    councilId, snapshot, activeHosted, isDesign, isThorough,
    proposerOutTokens, useWebSearch, effectiveModels, cachedFiles,
  } = req;

  const isFreshProposer = (assignmentId: string, checkWebSearch: boolean) => (fresh: Council): boolean => {
    if (fresh.status !== 'round1_blind' || fresh.briefRevision !== snapshot.briefRevision) return false;
    if (checkWebSearch && !isWebGroundingAllowed(fresh)) return false;
    const liveAsgn = fresh.assignments.find((a) => a.id === assignmentId);
    return Boolean(liveAsgn && liveAsgn.phase === 'round1_blind' && isAssignmentCurrentlyActive(fresh, liveAsgn));
  };
  const traceError = (seatId: string, detail: string, cost = 0, claimKey?: string, lim?: SeatLimitation) =>
    deps.recordTrace(councilId, seatId, 'council.hosted_seat_error', detail, cost, claimKey, false, lim);
  const claimCall = (
    assignmentId: string, seat: SeatConfig, claimKey: string, sys: string, usr: string,
    images: VisionImagePart[], docs: NativeDocumentPart[], search: boolean, thorough: boolean,
  ) => deps.claimHostedCall(
    councilId, seat.seatId, claimKey,
    estimateMaxCallCostUsd(seat.vendor, deps.getModelForVendor(seat.vendor, effectiveModels), sys, usr, proposerOutTokens, images.length, search, thorough, docs),
    isFreshProposer(assignmentId, search),
  );

  // Atomically claim active proposer assignments in bounded waves so transient concurrent reservations
  // never starve remaining seats once earlier seats settle actual spend and release their holds.
  let ranProposers = 0;
  const failedProposerAssignmentIds: string[] = [];
  let autoUnsealedCouncil: Council | null = null;
  let pendingItems = [...activeHosted];

  for (let wave = 0; wave < activeHosted.length && pendingItems.length > 0 && !autoUnsealedCouncil; wave += 1) {
    const eligible: HostedEligibleProposer[] = [];
    const deferredForNextWave: Array<{ item: HostedActiveProposer; error: string }> = [];
    for (const item of pendingItems) {
      const att = await deps.loadAttachmentsForSeat(snapshot, item.seat.seatId, item.seat.vendor, cachedFiles);
      const { systemPrompt: sys, userPrompt: usr } = buildHostedProposerPrompts({
        council: snapshot, seatId: item.seat.seatId, attachments: att, isDesign, isThorough, useWebSearch,
      });
      const claimKey = `hosted_claim:proposer:${item.assignment.id}`;
      const claim = await claimCall(item.assignment.id, item.seat, claimKey, sys, usr, att.images, att.documents, useWebSearch, isThorough);
      if (claim.claimed) {
        eligible.push({ ...item, sys, usr, images: att.images, documents: att.documents, delivery: att.delivery, claimKey });
      } else if (claim.transientReservationBlock && wave + 1 < activeHosted.length) {
        deferredForNextWave.push({ item, error: claim.error ?? 'budget cap exceeded' });
      } else if (claim.error) {
        await traceError(item.seat.seatId, `Hosted seat skipped: ${claim.error}`);
        if (claim.permanentBudgetBlock) failedProposerAssignmentIds.push(item.assignment.id);
      }
    }
    if (eligible.length === 0) {
      for (const deferred of deferredForNextWave) await traceError(deferred.item.seat.seatId, `Hosted seat skipped: ${deferred.error}`);
      break;
    }

    const results = await Promise.allSettled(
      eligible.map(async ({ assignment, seat, sys, usr, images, documents, delivery, claimKey }): Promise<'posted' | 'skipped_state' | 'failed'> => {
        let activeClaimKey: string | undefined = claimKey;
        let incurredCostUsd = 0;
        let calledProvider = false;
        try {
          const started = Date.now();
          calledProvider = true;
          let llm = await deps.callProvider(seat.vendor, sys, usr, 'proposer', images, isDesign, useWebSearch, effectiveModels, isThorough, documents);
          incurredCostUsd = llm.costUsd;
          const stripAnthropicCites = normalizeVendor(seat.vendor) === 'anthropic';
          let parsedRes = parseProposerJson(llm.text, isDesign, stripAnthropicCites);

          if (!parsedRes.ok) {
            await deps.recordTrace(
              councilId, seat.seatId, 'council.hosted_proposer_retry',
              `Retrying hosted proposer once after invalid JSON: ${parsedRes.error}`, incurredCostUsd, activeClaimKey,
            );
            incurredCostUsd = 0;
            activeClaimKey = undefined;
            const repair = buildHostedProposerRepairPrompt({ originalUserPrompt: usr, rawOutputText: llm.text, isDesign });
            const textOnly = repair.useTextOnlyRepair;
            const retryClaimKey = `${claimKey}:retry1`;
            const retryClaim = await claimCall(
              assignment.id, seat, retryClaimKey, sys, repair.userPrompt,
              textOnly ? [] : images, textOnly ? [] : documents, textOnly ? false : useWebSearch, textOnly ? false : isThorough,
            );
            if (retryClaim.claimed) {
              activeClaimKey = retryClaimKey;
              llm = await deps.callProvider(
                seat.vendor, sys, repair.userPrompt, 'proposer', textOnly ? [] : images, isDesign,
                textOnly ? false : useWebSearch, effectiveModels, textOnly ? false : isThorough,
                textOnly ? [] : documents, proposerOutTokens,
              );
              incurredCostUsd = llm.costUsd;
              parsedRes = parseProposerJson(llm.text, isDesign, stripAnthropicCites);
            } else if (retryClaim.error && /paused/i.test(retryClaim.error)) {
              return 'skipped_state';
            }
          }

          if (!parsedRes.ok) {
            await traceError(seat.seatId, parsedRes.error, incurredCostUsd, activeClaimKey);
            return 'failed';
          }
          const zoomOut = await deps.maybeRunEvidenceZoomFollowUp({
            councilId, snapshot, seat, mode: 'proposer', sys, usr, outTokens: proposerOutTokens, isDesign,
            effectiveModels, cachedFiles, claimKey, activeClaimKey, incurredCostUsd, initialLlm: llm, initialParsed: parsedRes,
            parseOutput: (rawText) => parseProposerJson(rawText, isDesign, stripAnthropicCites),
            validateFresh: isFreshProposer(assignment.id, false),
          });
          if (zoomOut.paused) return 'skipped_state';
          ({ llm, parsed: parsedRes, incurredCostUsd, activeClaimKey } = zoomOut);
          const { summary, body, artifactHtml } = parsedRes;
          const latencyMs = Date.now() - started;

          let submitErr: unknown = null;
          let unsealedThisCall: Council | null = null;
          const outcome = await deps.mutateCas<'posted' | 'skipped_state'>(councilId, 'council.hosted_proposal', seat.seatId, (fresh) => {
            unsealedThisCall = null;
            if (fresh.paused || fresh.briefRevision !== snapshot.briefRevision || fresh.status !== 'round1_blind') {
              recordSeatCost(fresh, seat.seatId, incurredCostUsd);
              if (activeClaimKey) appendClaimRelease(fresh, councilId, seat.seatId, activeClaimKey, fresh.paused);
              return { persist: true, value: 'skipped_state' };
            }
            const prevStatus = fresh.status;
            const seatRef = fresh.seats.find((s) => s.seatId === seat.seatId);
            if (seatRef) Object.assign(seatRef, { modelId: llm.modelId, vendorVerified: true });
            if (fresh.seatMetrics[seat.seatId]) fresh.seatMetrics[seat.seatId].modelId = llm.modelId;
            try {
              assertWithinBudget(fresh, incurredCostUsd);
              submitContribution(fresh, {
                seatId: seat.seatId, assignmentId: assignment.id, expectedBriefRevision: snapshot.briefRevision,
                kind: 'proposal', summary, body, ...(artifactHtml ? { artifactHtml } : {}),
                latencyMs, costUsd: incurredCostUsd, vendorVerified: true,
              });
              recordSeatEvidenceDelivery(fresh, seat.seatId, delivery);
              if (activeClaimKey) appendClaimRelease(fresh, councilId, seat.seatId, activeClaimKey);
              if (prevStatus === 'round1_blind' && (fresh.status as Council['status']) === 'synthesizing') {
                unsealedThisCall = structuredClone(fresh);
              }
              return { persist: true, value: 'posted' };
            } catch (err) {
              submitErr = err;
              return { persist: false, value: 'skipped_state' };
            }
          });
          if (submitErr) {
            await traceError(seat.seatId, `Hosted seat submission failed: ${submitErr instanceof Error ? submitErr.message : String(submitErr)}`, incurredCostUsd, activeClaimKey);
            return 'failed';
          }
          if (outcome === 'posted' && unsealedThisCall) autoUnsealedCouncil = unsealedThisCall;
          return outcome ?? 'skipped_state';
        } catch (err) {
          // Retain reservation headroom on ambiguous provider failures (timeouts/5xx/network) where tokens may have been billed.
          const msg = err instanceof Error ? err.message : String(err);
          const isDefinitePreBillError = !calledProvider || /not configured|HTTP 4(0[0134]|13|15|22)/i.test(msg);
          const limCode = classifyProviderLimitation(msg);
          const limitation: SeatLimitation | undefined = limCode ? {
            seatId: seat.seatId, vendor: seat.vendor, code: limCode, disposition: 'declined_participation',
            attachmentIds: [...delivery.deliveredDirectly, ...delivery.deliveredViaContactSheet],
            message: msg.slice(0, 220), briefRevision: snapshot.briefRevision,
            manifestRevision: delivery.manifestRevision, recordedAt: new Date().toISOString(),
          } : undefined;
          await traceError(seat.seatId, `Hosted seat skipped: ${msg}`, incurredCostUsd, incurredCostUsd > 0 || isDefinitePreBillError ? activeClaimKey : undefined, limitation);
          return 'failed';
        }
      }),
    );

    for (let i = 0; i < results.length; i++) {
      const res = results[i];
      if (res.status === 'fulfilled' && res.value === 'posted') ranProposers += 1;
      else if (res.status === 'rejected' || res.value === 'failed') failedProposerAssignmentIds.push(eligible[i].assignment.id);
    }
    pendingItems = deferredForNextWave.map((d) => d.item);
  }

  if (failedProposerAssignmentIds.length > 0) {
    const failedSet = new Set(failedProposerAssignmentIds);
    let retiredUnsealed: Council | null = null;
    const retired = await deps.mutateCas(councilId, 'council.proposer_failed', 'system', (fresh) => {
      retiredUnsealed = null;
      if (fresh.paused || fresh.status !== 'round1_blind' || fresh.briefRevision !== snapshot.briefRevision) {
        return { persist: false, value: false };
      }
      const prevStatus = fresh.status;
      let mutated = false;
      for (const a of fresh.assignments) {
        if (failedSet.has(a.id) && a.status === 'active') {
          a.status = 'timed_out';
          if (fresh.seatMetrics[a.seatId]) fresh.seatMetrics[a.seatId].timedOut = true;
          mutated = true;
        }
      }
      if (retireExpiredAssignments(fresh)) mutated = true;
      if (prevStatus === 'round1_blind' && (fresh.status as Council['status']) === 'synthesizing') {
        retiredUnsealed = structuredClone(fresh);
      }
      return { persist: mutated, value: mutated };
    });
    if (retired && retiredUnsealed) autoUnsealedCouncil = retiredUnsealed;
  }

  return { ranProposers, autoUnsealedCouncil };
}
