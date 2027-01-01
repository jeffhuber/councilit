export type ModelVendor = 'anthropic' | 'openai' | 'google';
export type HostedSeatVendor = ModelVendor | 'xai';
export type HostedProviderSource = 'direct' | 'vercel_ai_gateway' | 'openrouter' | 'none';
export type GatewayKind = 'vercel_ai_gateway' | 'openrouter';

export interface ModelCatalogEntry {
  id: string;
  vendor: ModelVendor;
  inUsd: number;
  outUsd: number;
  longContextThreshold?: number;
  longContextInUsd?: number;
  longContextOutUsd?: number;
  supportsVision: boolean;
  supportsWebGrounding: boolean;
  isReasoning?: boolean;
}

export const MODEL_CATALOG: readonly ModelCatalogEntry[] = Object.freeze([
  // Anthropic ($/1M tokens)
  Object.freeze({ id: 'claude-opus-4-6', vendor: 'anthropic', inUsd: 5.0, outUsd: 25.0, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'claude-opus-4-5', vendor: 'anthropic', inUsd: 5.0, outUsd: 25.0, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'claude-sonnet-4-6', vendor: 'anthropic', inUsd: 3.0, outUsd: 15.0, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'claude-sonnet-4-5', vendor: 'anthropic', inUsd: 3.0, outUsd: 15.0, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'claude-haiku-4-5', vendor: 'anthropic', inUsd: 1.0, outUsd: 5.0, supportsVision: true, supportsWebGrounding: true }),
  // OpenAI ($/1M tokens)
  Object.freeze({ id: 'gpt-5.4', vendor: 'openai', inUsd: 2.5, outUsd: 15.0, longContextThreshold: 272_000, longContextInUsd: 5.0, longContextOutUsd: 22.5, supportsVision: true, supportsWebGrounding: true, isReasoning: true }),
  Object.freeze({ id: 'gpt-5.4-mini', vendor: 'openai', inUsd: 0.75, outUsd: 4.5, supportsVision: true, supportsWebGrounding: true, isReasoning: true }),
  Object.freeze({ id: 'gpt-4.1-nano', vendor: 'openai', inUsd: 0.1, outUsd: 0.4, supportsVision: true, supportsWebGrounding: false }),
  Object.freeze({ id: 'gpt-4.1-mini', vendor: 'openai', inUsd: 0.4, outUsd: 1.6, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'gpt-4.1', vendor: 'openai', inUsd: 2.0, outUsd: 8.0, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'gpt-4o-mini', vendor: 'openai', inUsd: 0.15, outUsd: 0.6, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'gpt-4o', vendor: 'openai', inUsd: 2.5, outUsd: 10.0, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'o4-mini', vendor: 'openai', inUsd: 1.1, outUsd: 4.4, supportsVision: true, supportsWebGrounding: true, isReasoning: true }),
  Object.freeze({ id: 'o3', vendor: 'openai', inUsd: 10.0, outUsd: 40.0, supportsVision: true, supportsWebGrounding: true, isReasoning: true }),
  // Google ($/1M tokens)
  Object.freeze({ id: 'gemini-2.5-flash-lite', vendor: 'google', inUsd: 0.1, outUsd: 0.4, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'gemini-2.5-flash', vendor: 'google', inUsd: 0.3, outUsd: 2.5, supportsVision: true, supportsWebGrounding: true }),
  Object.freeze({ id: 'gemini-2.5-pro', vendor: 'google', inUsd: 1.25, outUsd: 10.0, longContextThreshold: 200_000, longContextInUsd: 2.5, longContextOutUsd: 15.0, supportsVision: true, supportsWebGrounding: true }),
]);

export const UNKNOWN_MODEL_CEILING_RATE = Object.freeze({ inUsd: 30.0, outUsd: 120.0 } as const);

export const VENDOR_CEILING_FLOORS: Readonly<Record<ModelVendor, { inUsd: number; outUsd: number }>> = Object.freeze({
  anthropic: Object.freeze({ inUsd: 15.0, outUsd: 75.0 }),
  openai: Object.freeze({ inUsd: 10.0, outUsd: 40.0 }),
  google: Object.freeze({ inUsd: 5.0, outUsd: 20.0 }),
});

export const HOSTED_DEFAULT_MODELS = Object.freeze({
  anthropic: 'claude-sonnet-4-6',
  openai: 'gpt-4.1-mini',
  google: 'gemini-2.5-flash',
} as const);

export const HOSTED_THOROUGH_MODELS = Object.freeze({
  anthropic: 'claude-opus-4-6',
  openai: 'gpt-4.1',
  google: 'gemini-2.5-pro',
  xai: 'grok-4',
} as const);

export const HOSTED_DEFAULT_XAI_MODEL = 'grok-4';
export const XAI_CEILING_FLOOR = Object.freeze({ inUsd: 10.0, outUsd: 40.0 } as const);

const XAI_MODEL_RATES: Readonly<Record<string, { inUsd: number; outUsd: number }>> = Object.freeze({
  'grok-4': Object.freeze({ inUsd: 3.0, outUsd: 15.0 }),
  'grok-4-0709': Object.freeze({ inUsd: 3.0, outUsd: 15.0 }),
  'grok-4-fast': Object.freeze({ inUsd: 0.4, outUsd: 1.0 }),
  'grok-4-fast-reasoning': Object.freeze({ inUsd: 0.4, outUsd: 1.0 }),
  'grok-4-fast-non-reasoning': Object.freeze({ inUsd: 0.4, outUsd: 1.0 }),
  'grok-3': Object.freeze({ inUsd: 3.0, outUsd: 15.0 }),
  'grok-3-mini': Object.freeze({ inUsd: 0.3, outUsd: 0.5 }),
});

const VENDOR_CUSTOM_MODEL_RE: Readonly<Record<HostedSeatVendor, RegExp>> = Object.freeze({
  anthropic: /^(?:anthropic\/)?claude-[a-z0-9][a-z0-9._-]{1,63}$/i,
  openai: /^(?:openai\/)?(?:gpt-|o[1-9]|chatgpt-)[a-z0-9._-]{1,63}$/i,
  google: /^(?:google\/)?gemini-[a-z0-9][a-z0-9._-]{1,63}$/i,
  xai: /^(?:(?:x-ai|xai)\/)?grok-[a-z0-9][a-z0-9._-]{0,63}$/i,
});

export function resolveValidModelIdForVendor(modelId: string, vendor: HostedSeatVendor): string | null {
  const trimmed = modelId.trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (!VENDOR_CUSTOM_MODEL_RE[vendor].test(trimmed)) {
    const entry = getModelCatalogEntry(trimmed);
    return entry && entry.vendor === vendor ? entry.id : null;
  }
  const bare = trimmed.toLowerCase().replace(/^(?:anthropic|openai|google|x-ai|xai)\//, '');
  const entry = getModelCatalogEntry(bare);
  if (entry) return entry.vendor === vendor ? entry.id : null;
  return bare;
}

export const WEB_SEARCH_FEES_USD = Object.freeze({
  anthropicPerRequest: 0.01,
  openaiPerCall: 0.03,
  googlePerCall: 0.035,
  costBufferUsd: 0.09,
} as const);

const MODEL_CATALOG_BY_ID = new Map<string, ModelCatalogEntry>(
  MODEL_CATALOG.map((entry) => [entry.id, entry]),
);

export function getModelCatalogEntry(modelId: string): ModelCatalogEntry | null {
  const norm = modelId.trim().toLowerCase();
  if (!norm) return null;
  const base = norm.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
  return MODEL_CATALOG_BY_ID.get(norm) ?? MODEL_CATALOG_BY_ID.get(base) ?? null;
}

export function resolveModelRate(modelId: string): { inUsd: number; outUsd: number; known: boolean } {
  const entry = getModelCatalogEntry(modelId);
  if (entry) return { inUsd: entry.inUsd, outUsd: entry.outUsd, known: true };
  const norm = modelId.trim().toLowerCase().replace(/^(?:x-ai|xai)\//, '');
  const base = norm.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
  const xaiRate = Object.prototype.hasOwnProperty.call(XAI_MODEL_RATES, norm)
    ? XAI_MODEL_RATES[norm]
    : Object.prototype.hasOwnProperty.call(XAI_MODEL_RATES, base)
      ? XAI_MODEL_RATES[base]
      : undefined;
  if (xaiRate) return { inUsd: xaiRate.inUsd, outUsd: xaiRate.outUsd, known: true };
  if (/^grok-[a-z0-9]/i.test(norm)) return { ...XAI_CEILING_FLOOR, known: false };
  return { ...UNKNOWN_MODEL_CEILING_RATE, known: false };
}

export function estimateTokenCostUsd(modelId: string, inputTokens: number, outputTokens: number): number {
  const safeIn = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const safeOut = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  const entry = getModelCatalogEntry(modelId);
  if (entry?.longContextThreshold && safeIn > entry.longContextThreshold && entry.longContextInUsd !== undefined && entry.longContextOutUsd !== undefined) {
    return (safeIn * entry.longContextInUsd + safeOut * entry.longContextOutUsd) / 1_000_000;
  }
  const rate = resolveModelRate(modelId);
  return (safeIn * rate.inUsd + safeOut * rate.outUsd) / 1_000_000;
}

export function resolveGatewayModelSlug(modelId: string, gateway: GatewayKind, vendor?: HostedSeatVendor): string {
  const trimmed = modelId.trim();
  if (!trimmed) return '';
  if (trimmed.includes('/')) {
    const parts = trimmed.toLowerCase().split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error(`Invalid gateway model slug '${trimmed}'`);
    const prefixOk =
      !vendor ||
      parts[0] === vendor ||
      (vendor === 'xai' && (parts[0] === 'x-ai' || parts[0] === 'xai'));
    if (!prefixOk) throw new Error(`Model '${trimmed}' does not match vendor '${vendor}'`);
    if (vendor === 'xai') return `${gateway === 'openrouter' ? 'x-ai' : 'xai'}/${parts[1]}`;
    return `${parts[0]}/${parts[1]}`;
  }
  const entry = getModelCatalogEntry(trimmed);
  const resolvedVendor: HostedSeatVendor | undefined = vendor ?? entry?.vendor;
  const canonical = entry?.id ?? trimmed.toLowerCase();
  if (resolvedVendor === 'anthropic') {
    return `anthropic/${canonical.replace(/-(?!\d{4}-)(\d{1,2})-(\d{1,2})(?=$|-)/, '-$1.$2')}`;
  }
  if (resolvedVendor === 'openai' || resolvedVendor === 'google') {
    return `${resolvedVendor}/${canonical}`;
  }
  if (resolvedVendor === 'xai') {
    return `${gateway === 'openrouter' ? 'x-ai' : 'xai'}/${canonical}`;
  }
  return canonical;
}
