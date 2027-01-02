import {
  assertWithinBudget, isAssignmentCurrentlyActive, proposeDraft, recordSeatCost, retireExpiredAssignments,
  type Assignment, type Council, type HostedSeatVendor, type SeatConfig, type SeatLimitation, type WorkspaceId,
} from '@councilit/shared';
import {
  CHAIR_MAX_OUTPUT_TOKENS, DESIGN_CHAIR_MAX_OUTPUT_TOKENS, THOROUGH_CHAIR_MAX_OUTPUT_TOKENS,
  type HostedCallClaimResult, type HostedMutateCasFn,
} from './cloud-seats-calls.js';
import { appendClaimRelease, estimateMaxCallCostUsd } from './cloud-seats-helpers.js';
import type { LoadedSeatAttachments } from './cloud-seats-media.js';
import { buildHostedChairPrompts, buildHostedChairRepairPrompt, parseHostedChairOutput } from './cloud-seats-prompts.js';
import { classifyProviderLimitation, isWebGroundingAllowed, recordSeatEvidenceDelivery } from './cloud-seats-schemas.js';
import type { LlmCallResult, NativeDocumentPart, VisionImagePart } from './providers/types.js';

export type HostedEffectiveModels = { anthropic: string; openai: string; google: string; xai?: string };

export interface HostedChairTurnDeps {
  loadAttachmentsForSeat: (council: Council, seatId: string, vendor: string) => Promise<LoadedSeatAttachments>;
  getEffectiveModels: (workspaceId: WorkspaceId, thorough?: boolean) => Promise<HostedEffectiveModels>;
  getModelForVendor: (vendor: string, effectiveModels?: HostedEffectiveModels) => string;
  claimHostedCall: (
    councilId: string, seatId: string, claimKey: string, reserveCostUsd: number, validateFresh: (fresh: Council) => boolean,
  ) => Promise<HostedCallClaimResult>;
  callProvider: (
    vendor: string, systemPrompt: string, userPrompt: string, mode: 'chair', images: VisionImagePart[],
    isDesign: boolean, useWebSearch: boolean, effectiveModels: HostedEffectiveModels, thorough: boolean, documents: NativeDocumentPart[],
  ) => Promise<LlmCallResult>;
  mutateCas: HostedMutateCasFn;
  recordTrace: (
    councilId: string, seatId: string, eventType: string, detail: string,
    incurredCostUsd?: number, releaseClaimKey?: string, retryableRelease?: boolean, limitation?: SeatLimitation,
  ) => Promise<void>;
  onCritiqueOpened?: (council: Council) => Promise<void>;
  maxCritiqueRounds: number;
}

export interface HostedChairTurnRequest {
  councilId: string;
  snapshot: Council;
  chair: SeatConfig;
  activeChairAsgn: Assignment | undefined;
  vendor: HostedSeatVendor;
}

export async function executeHostedChairTurn(
  deps: HostedChairTurnDeps,
  req: HostedChairTurnRequest,
): Promise<boolean> {
  const { councilId, snapshot, chair, activeChairAsgn, vendor } = req;
  let incurredCostUsd = 0;
  let claimedKey: string | undefined;
  let chairDeliveredIds: string[] = [];
  let chairManifestRevision: number | undefined;

  try {
    const latestDraft = snapshot.drafts[snapshot.drafts.length - 1] ?? null;
    const isDesign = snapshot.category === 'ui_design';
    const isThorough = snapshot.deliberationDepth === 'thorough';
    const chairOutTokens = isDesign ? DESIGN_CHAIR_MAX_OUTPUT_TOKENS : isThorough ? THOROUGH_CHAIR_MAX_OUTPUT_TOKENS : CHAIR_MAX_OUTPUT_TOKENS;
    const useWebSearch = isWebGroundingAllowed(snapshot);
    const chairAtt = await deps.loadAttachmentsForSeat(snapshot, chair.seatId, vendor);
    chairDeliveredIds = [...chairAtt.delivery.deliveredDirectly, ...chairAtt.delivery.deliveredViaContactSheet];
    chairManifestRevision = chairAtt.delivery.manifestRevision;
    const effectiveModels = await deps.getEffectiveModels(snapshot.workspaceId, isThorough);

    const { systemPrompt: sys, userPrompt: usr, openBlockingFindingIds, consumedHandoffIds } = buildHostedChairPrompts({
      council: snapshot, chairSeatId: chair.seatId, latestDraft, attachments: chairAtt, isDesign, isThorough, useWebSearch,
    });

    const isFreshChairState = (fresh: Council): boolean => {
      if (fresh.briefRevision !== snapshot.briefRevision) return false;
      if (useWebSearch && !isWebGroundingAllowed(fresh)) return false;
      const freshLatestHash = fresh.drafts[fresh.drafts.length - 1]?.draftHash ?? null;
      if (freshLatestHash !== (latestDraft?.draftHash ?? null)) return false;
      if (activeChairAsgn) {
        const liveChairAsgn = fresh.assignments.find((a) => a.id === activeChairAsgn.id);
        if (!liveChairAsgn || !isAssignmentCurrentlyActive(fresh, liveChairAsgn)) return false;
        return fresh.status === 'synthesizing' || fresh.status === 'revising' || fresh.status === 'degraded';
      }
      return fresh.status === 'synthesizing' || fresh.status === 'revising';
    };

    const chairModelId = deps.getModelForVendor(vendor, effectiveModels);
    let started: number | undefined;

    const runClaimedChairCall = async (key: string, prompt: string, unclaimedFallbackError?: string) => {
      const maxCost = estimateMaxCallCostUsd(
        vendor, chairModelId, sys, prompt, chairOutTokens, chairAtt.images.length, useWebSearch, isThorough, chairAtt.documents,
      );
      const claim = await deps.claimHostedCall(councilId, chair.seatId, key, maxCost, isFreshChairState);
      if (!claim.claimed) {
        if (claim.permanentBudgetBlock && activeChairAsgn) {
          await deps.recordTrace(
            councilId, chair.seatId, 'council.hosted_chair_error',
            `Built-in Hub Chair skipped: ${claim.error ?? 'budget cap exceeded'}`,
          );
          await deps.mutateCas(councilId, 'council.chair_budget_blocked', 'system', (fresh) => {
            if (fresh.paused || fresh.briefRevision !== snapshot.briefRevision) return { persist: false, value: false };
            const liveAsgn = fresh.assignments.find((a) => a.id === activeChairAsgn.id && a.status === 'active');
            if (!liveAsgn) return { persist: false, value: false };
            liveAsgn.status = 'timed_out';
            if (fresh.seatMetrics[chair.seatId]) fresh.seatMetrics[chair.seatId].timedOut = true;
            retireExpiredAssignments(fresh);
            return { persist: true, value: true };
          });
          return null;
        }
        if (claim.error) throw new Error(claim.error);
        if (unclaimedFallbackError) throw new Error(unclaimedFallbackError);
        return null;
      }
      claimedKey = key;
      started ??= Date.now();
      const callLlm = await deps.callProvider(
        vendor, sys, prompt, 'chair', chairAtt.images, isDesign, useWebSearch, effectiveModels, isThorough, chairAtt.documents,
      );
      incurredCostUsd = callLlm.costUsd;
      const parsed = parseHostedChairOutput({
        rawText: callLlm.text, stripAnthropicCites: vendor === 'anthropic', isDesign, briefRevision: snapshot.briefRevision,
      });
      return { llm: callLlm, chairOut: parsed };
    };

    const claimKey = `hosted_claim:chair:${activeChairAsgn?.id ?? `${snapshot.status}:rev${snapshot.briefRevision}:d${snapshot.drafts.length}`}`;
    const firstAttempt = await runClaimedChairCall(claimKey, usr);
    if (!firstAttempt) return false;
    let { llm, chairOut } = firstAttempt;

    // If the Chair omitted any open P0/P1 finding ID, run at most 1 budget-reserved repair call listing the exact missing IDs.
    const missingBlockingIds = openBlockingFindingIds.filter(
      (id) => !chairOut.dispositions.some((d) => d && typeof d.findingId === 'string' && d.findingId === id),
    );
    if (missingBlockingIds.length > 0) {
      await deps.recordTrace(
        councilId, chair.seatId, 'council.hosted_chair_retry',
        `Retrying Hub Chair once for omitted P0/P1 dispositions: ${missingBlockingIds.join(', ')}`,
        incurredCostUsd, claimedKey,
      );
      incurredCostUsd = 0;
      claimedKey = undefined;
      const retryAttempt = await runClaimedChairCall(
        `${claimKey}:retry1`,
        buildHostedChairRepairPrompt(usr, missingBlockingIds),
        'Chair disposition repair retry declined.',
      );
      if (!retryAttempt) return false;
      ({ llm, chairOut } = retryAttempt);
    }

    const { markdown, artifactHtml, whatCouldChange, versionNote, gateOutcomeHint, dispositions } = chairOut;
    const activeClaimKey = claimedKey ?? claimKey;
    const expectedDraftHash = latestDraft?.draftHash;

    let draftErr: unknown = null;
    let critiqueOpenedCouncil: Council | null = null;
    const posted = await deps.mutateCas(councilId, 'council.hosted_chair_draft', chair.seatId, (fresh) => {
      critiqueOpenedCouncil = null;
      if (
        fresh.paused ||
        fresh.briefRevision !== snapshot.briefRevision ||
        (fresh.status !== 'synthesizing' && fresh.status !== 'revising' && fresh.status !== 'degraded')
      ) {
        recordSeatCost(fresh, chair.seatId, llm.costUsd);
        appendClaimRelease(fresh, councilId, chair.seatId, activeClaimKey, fresh.paused);
        return { persist: true, value: false };
      }
      try {
        assertWithinBudget(fresh, llm.costUsd);
        const chairRef = fresh.seats.find((s) => s.seatId === chair.seatId);
        if (chairRef) {
          chairRef.modelId = llm.modelId;
          chairRef.vendorVerified = true;
        }
        if (fresh.seatMetrics[chair.seatId]) {
          fresh.seatMetrics[chair.seatId].modelId = llm.modelId;
          fresh.seatMetrics[chair.seatId].latencyMs = Date.now() - (started ?? Date.now());
        }
        recordSeatEvidenceDelivery(fresh, chair.seatId, chairAtt.delivery);
        // When no findings exist yet (initial Draft v1), ignore stray non-finding entries; when findings exist, pass verbatim so Quorate fails closed.
        const effectiveDispositions = fresh.findings.length === 0 ? [] : dispositions;
        const openCritiqueRound =
          fresh.deliberationDepth === 'thorough' &&
          fresh.round < Math.min(fresh.maxRounds, deps.maxCritiqueRounds) &&
          fresh.seats.some((s) => s.seatId !== chair.seatId);
        if (consumedHandoffIds.size > 0 && fresh.handoffs?.length) {
          const readTs = new Date().toISOString();
          for (const h of fresh.handoffs) {
            if (consumedHandoffIds.has(h.id) && h.targetChairSeatId === chair.seatId && (h.status === 'received' || h.status === 'assigned')) {
              h.status = 'read';
              h.readAt = readTs;
            }
          }
        }
        proposeDraft(fresh, {
          chairSeatId: chair.seatId,
          assignmentId: activeChairAsgn?.id,
          expectedBriefRevision: snapshot.briefRevision,
          expectedDraftHash,
          markdown,
          ...(artifactHtml ? { artifactHtml } : {}),
          whatCouldChange,
          versionNote,
          dispositions: effectiveDispositions,
          gateOutcomeHint,
          openCritiqueRound,
          chairVendorVerified: true,
        });
        recordSeatCost(fresh, chair.seatId, llm.costUsd);
        appendClaimRelease(fresh, councilId, chair.seatId, activeClaimKey);
        if ((fresh.status as Council['status']) === 'critiquing') {
          critiqueOpenedCouncil = structuredClone(fresh);
        }
        return { persist: true, value: true };
      } catch (err) {
        draftErr = err;
        return { persist: false, value: false };
      }
    });
    if (draftErr) throw draftErr;
    if (posted) {
      // Cost and claim release already persisted atomically inside mutateCas.
      incurredCostUsd = 0;
      claimedKey = undefined;
    }
    if (posted && critiqueOpenedCouncil && deps.onCritiqueOpened) {
      await deps.onCritiqueOpened(critiqueOpenedCouncil).catch(() => undefined);
    }
    return Boolean(posted);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isDefinitePreBillError = /not configured|HTTP 4(0[0134]|13|15|22)/i.test(msg);
    const limCode = classifyProviderLimitation(msg);
    const limitation: SeatLimitation | undefined = limCode
      ? {
          seatId: chair.seatId,
          vendor,
          code: limCode,
          disposition: 'declined_participation',
          attachmentIds: chairDeliveredIds,
          message: msg.slice(0, 220),
          briefRevision: snapshot.briefRevision,
          ...(chairManifestRevision !== undefined ? { manifestRevision: chairManifestRevision } : {}),
          recordedAt: new Date().toISOString(),
        }
      : undefined;
    await deps.recordTrace(
      councilId, chair.seatId, 'council.hosted_chair_error', `Built-in Hub Chair skipped: ${msg}`,
      incurredCostUsd, incurredCostUsd > 0 || isDefinitePreBillError ? claimedKey : undefined, false, limitation,
    );
    return false;
  }
}
