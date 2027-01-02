import { randomUUID } from 'node:crypto';
import {
  assertWithinBudget,
  getCouncilSpentUsd,
  normalizeVendor,
  type Council,
  type HostedProviderSource,
  type HostedSeatVendor,
} from '@councilit/shared';
import {
  MAX_OUTPUT_TOKENS,
  VISION_IMAGE_TOKEN_ESTIMATE,
  estimateDocumentsTokens,
  estimateMaxCallCostUsd,
  getOutstandingReservedUsd,
  isClaimBlocked,
} from './cloud-seats-helpers.js';
import {
  CHAIR_ANTHROPIC_TOOL,
  CRITIC_ANTHROPIC_TOOL,
  PROPOSER_ANTHROPIC_TOOL,
  RUBRIC_ANTHROPIC_TOOL,
  stripWebGroundingNote,
} from './cloud-seats-schemas.js';
import { callAnthropicProvider } from './providers/anthropic.js';
import { callGatewayProvider } from './providers/gateway.js';
import { callGeminiProvider } from './providers/gemini.js';
import { buildOpenAiResponseFormat, callOpenAiProvider } from './providers/openai.js';
import type { LlmCallResult, NativeDocumentPart, VisionImagePart } from './providers/types.js';
import { RUBRIC_MAX_OUTPUT_TOKENS } from './rubric-judge.js';
import type { CouncilStore } from './store.js';

export const DESIGN_LLM_TIMEOUT_MS = 120_000;
export const THOROUGH_LLM_TIMEOUT_MS = 300_000;
export const CRITIC_MAX_OUTPUT_TOKENS = 2400;
export const CHAIR_MAX_OUTPUT_TOKENS = 3200;
export const THOROUGH_PROPOSER_MAX_OUTPUT_TOKENS = 8192;
export const THOROUGH_CRITIC_MAX_OUTPUT_TOKENS = 8192;
export const THOROUGH_CHAIR_MAX_OUTPUT_TOKENS = 16384;
export const DESIGN_PROPOSER_MAX_OUTPUT_TOKENS = 6400;
export const DESIGN_CHAIR_MAX_OUTPUT_TOKENS = 7200;

export type HostedCallMode = 'proposer' | 'critic' | 'chair' | 'rubric';

export type HostedMutateCasFn = <T>(
  councilId: string,
  eventType: string,
  actorSeatId: string,
  mutate: (council: Council) => { persist: boolean; value: T },
) => Promise<T | null>;

export interface HostedCallClaimResult {
  claimed: boolean;
  error?: string;
  permanentBudgetBlock?: boolean;
  transientReservationBlock?: boolean;
}

export interface HostedProviderCallDeps {
  timeoutMs: number;
  hasCustomTimeout: boolean;
  fetchImpl: typeof fetch;
  resolveProviderRoute: (vendor: HostedSeatVendor) => { source: HostedProviderSource; apiKey: string };
  geminiResponseSchemas: Record<HostedCallMode, Record<string, unknown>>;
}

export interface HostedProviderCallRequest {
  vendor: string;
  modelId: string;
  systemPrompt: string;
  userPrompt: string;
  mode?: HostedCallMode;
  images?: VisionImagePart[];
  isDesign?: boolean;
  useWebSearch?: boolean;
  thorough?: boolean;
  documents?: NativeDocumentPart[];
  maxOutputTokensOverride?: number;
}

export async function executeHostedProviderCall(
  deps: HostedProviderCallDeps,
  req: HostedProviderCallRequest,
): Promise<LlmCallResult> {
  const {
    vendor, modelId, systemPrompt, userPrompt, mode = 'proposer', images = [],
    isDesign = false, useWebSearch = false, thorough = false, documents = [], maxOutputTokensOverride,
  } = req;
  const norm = normalizeVendor(vendor);
  const signal = AbortSignal.timeout(
    deps.hasCustomTimeout
      ? deps.timeoutMs
      : thorough || (maxOutputTokensOverride !== undefined && maxOutputTokensOverride > CHAIR_MAX_OUTPUT_TOKENS)
        ? Math.max(deps.timeoutMs, THOROUGH_LLM_TIMEOUT_MS)
        : isDesign
          ? Math.max(deps.timeoutMs, DESIGN_LLM_TIMEOUT_MS)
          : deps.timeoutMs,
  );
  const maxOutputTokens =
    maxOutputTokensOverride ??
    (mode === 'rubric'
      ? RUBRIC_MAX_OUTPUT_TOKENS
      : mode === 'chair'
        ? (isDesign ? DESIGN_CHAIR_MAX_OUTPUT_TOKENS : thorough ? THOROUGH_CHAIR_MAX_OUTPUT_TOKENS : CHAIR_MAX_OUTPUT_TOKENS)
        : mode === 'critic'
          ? (thorough ? THOROUGH_CRITIC_MAX_OUTPUT_TOKENS : CRITIC_MAX_OUTPUT_TOKENS)
          : (isDesign ? DESIGN_PROPOSER_MAX_OUTPUT_TOKENS : thorough ? THOROUGH_PROPOSER_MAX_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS));
  const fallbackInputTokens =
    systemPrompt.length +
    userPrompt.length +
    images.length * VISION_IMAGE_TOKEN_ESTIMATE +
    estimateDocumentsTokens(documents) +
    512;
  const baseCtx = {
    systemPrompt, userPrompt, maxOutputTokens, fallbackInputTokens, images, documents,
    useWebSearch, thorough, signal, fetchImpl: deps.fetchImpl, stripWebGroundingNote,
  };
  let directApiKey = '';
  if (norm === 'anthropic' || norm === 'openai' || norm === 'google' || norm === 'xai') {
    const route = deps.resolveProviderRoute(norm);
    if (route.source === 'vercel_ai_gateway' || route.source === 'openrouter' || (norm === 'xai' && route.source === 'direct')) {
      return callGatewayProvider(
        norm === 'xai' && route.source === 'direct' ? 'xai_direct' : (route.source as 'vercel_ai_gateway' | 'openrouter'),
        norm,
        {
          ...baseCtx,
          apiKey: route.apiKey,
          modelId,
          estimateFallbackCostUsd: (p, usedSearch) =>
            estimateMaxCallCostUsd(norm, modelId, systemPrompt, p, maxOutputTokens, images.length, usedSearch, thorough, documents),
        },
        mode,
        isDesign,
      );
    }
    directApiKey = route.apiKey;
  }
  if (norm === 'anthropic') {
    const baseTool =
      mode === 'rubric'
        ? RUBRIC_ANTHROPIC_TOOL
        : mode === 'chair'
          ? CHAIR_ANTHROPIC_TOOL
          : mode === 'critic'
            ? CRITIC_ANTHROPIC_TOOL
            : PROPOSER_ANTHROPIC_TOOL;
    const tool =
      isDesign && (mode === 'proposer' || mode === 'chair')
        ? { ...baseTool, input_schema: { ...baseTool.input_schema, required: [...baseTool.input_schema.required, 'artifactHtml'] } }
        : baseTool;
    return callAnthropicProvider({
      ...baseCtx,
      apiKey: directApiKey,
      modelId,
      tool,
      estimateFallbackCostUsd: (p, usedSearch) =>
        estimateMaxCallCostUsd('anthropic', modelId, systemPrompt, p, maxOutputTokens, images.length, usedSearch, thorough, documents),
    });
  }
  if (norm === 'openai') {
    return callOpenAiProvider({
      ...baseCtx,
      apiKey: directApiKey,
      modelId,
      responseFormat: buildOpenAiResponseFormat(mode, isDesign),
      estimateFallbackCostUsd: (p, usedSearch) =>
        estimateMaxCallCostUsd('openai', modelId, systemPrompt, p, maxOutputTokens, images.length, usedSearch, thorough, documents),
    });
  }
  if (norm === 'google') {
    const baseSchema = deps.geminiResponseSchemas[mode] as { properties: Record<string, unknown>; required: string[] };
    const responseSchema =
      isDesign && (mode === 'proposer' || mode === 'chair')
        ? { ...baseSchema, properties: { ...baseSchema.properties, artifactHtml: { type: 'STRING' } }, required: [...baseSchema.required, 'artifactHtml'] }
        : baseSchema;
    return callGeminiProvider({
      ...baseCtx,
      apiKey: directApiKey,
      modelId,
      responseSchema,
      estimateFallbackCostUsd: (p, usedSearch) =>
        estimateMaxCallCostUsd('google', modelId, systemPrompt, p, maxOutputTokens, images.length, usedSearch, thorough, documents),
    });
  }
  throw new Error(`Unsupported hosted cloud vendor '${vendor}'.`);
}

export interface HostedClaimCallDeps {
  store: Pick<CouncilStore, 'getCouncil' | 'claimHostedSpendReservation' | 'settleHostedSpendReservation'>;
  dailySpendCapUsd: number;
  workspaceDailySpendCapUsd?: number;
  activeSpendReservations: Map<string, string>;
  mutateCas: HostedMutateCasFn;
}

export interface HostedClaimCallRequest {
  councilId: string;
  seatId: string;
  claimKey: string;
  reserveCostUsd: number;
  validateFresh: (fresh: Council) => boolean;
  allowPaidOverride?: boolean;
}

// Persist a CAS-guarded claim + aggregate reservation across Hub instances so concurrent replicas cannot duplicate or overspend paid calls.
export async function claimHostedSeatCall(
  deps: HostedClaimCallDeps,
  req: HostedClaimCallRequest,
): Promise<HostedCallClaimResult> {
  const { councilId, seatId, claimKey, reserveCostUsd, validateFresh, allowPaidOverride = false } = req;
  const snap = await deps.store.getCouncil(councilId);
  if (!snap) return { claimed: false };
  const mapKey = `${councilId}:${claimKey}`;
  const reservationId = `sp_${randomUUID().slice(0, 12)}`;
  const reserved = await deps.store.claimHostedSpendReservation({
    reservationId,
    workspaceId: snap.workspaceId,
    councilId,
    reserveUsd: reserveCostUsd,
    dailyCapUsd: deps.dailySpendCapUsd,
    ...(deps.workspaceDailySpendCapUsd !== undefined ? { workspaceDailyCapUsd: deps.workspaceDailySpendCapUsd } : {}),
  });
  if (!reserved.ok) {
    return {
      claimed: false,
      transientReservationBlock: true,
      error:
        reserved.code === 'daily_cap'
          ? `Global Hub daily hosted spend cap ($${reserved.limitUsd.toFixed(2)}) reached.`
          : reserved.code === 'workspace_daily_cap'
            ? `Workspace 24-hour hosted spend limit ($${reserved.limitUsd.toFixed(2)}) reached (isolated to this workspace; wait for the 24-hour window to roll over or use local runner seats).`
            : `Workspace introductory credit cap ($${reserved.limitUsd.toFixed(2)}) reached.`,
    };
  }
  deps.activeSpendReservations.set(mapKey, reservationId);
  let res: HostedCallClaimResult | null = null;
  try {
    res = await deps.mutateCas<HostedCallClaimResult>(
      councilId,
      'council.hosted_claim',
      seatId,
      (fresh) => {
        if (fresh.paused || (!fresh.allowPaidCloudSeats && !allowPaidOverride)) {
          return { persist: false, value: { claimed: false, error: 'council paused or paid seats disabled' } };
        }
        if (!validateFresh(fresh)) {
          return { persist: false, value: { claimed: false } };
        }
        if (isClaimBlocked(fresh, claimKey)) {
          return { persist: false, value: { claimed: false } };
        }
        const outstandingReservedUsd = getOutstandingReservedUsd(fresh);
        try {
          const budgetTarget = allowPaidOverride ? { ...fresh, allowPaidCloudSeats: true } : fresh;
          assertWithinBudget(budgetTarget, outstandingReservedUsd + reserveCostUsd);
        } catch (err) {
          const soloExceedsCap = getCouncilSpentUsd(fresh) + reserveCostUsd > (fresh.budgetCapUsd ?? 0);
          return {
            persist: false,
            value: {
              claimed: false,
              error: err instanceof Error ? err.message : String(err),
              permanentBudgetBlock: soloExceedsCap,
              transientReservationBlock: !soloExceedsCap && outstandingReservedUsd > 0,
            },
          };
        }
        fresh.handoffTrace.push({
          id: `tr_${randomUUID().slice(0, 8)}`,
          councilId,
          seatId,
          round: fresh.round,
          stage: 'wake_sent',
          detail: `${claimKey}|reserve=${reserveCostUsd.toFixed(6)}`,
          createdAt: new Date().toISOString(),
        });
        return { persist: true, value: { claimed: true } };
      },
    );
  } catch (err) {
    deps.activeSpendReservations.delete(mapKey);
    await deps.store.settleHostedSpendReservation({ reservationId, workspaceId: snap.workspaceId, councilId, actualCostUsd: 0 }).catch(() => undefined);
    throw err;
  }
  if (!res?.claimed) {
    deps.activeSpendReservations.delete(mapKey);
    await deps.store.settleHostedSpendReservation({ reservationId, workspaceId: snap.workspaceId, councilId, actualCostUsd: 0 }).catch(() => undefined);
  }
  return res ?? { claimed: false };
}
