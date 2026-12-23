export type ModelVendor = 'anthropic' | 'openai' | 'google';
export type HostedProviderSource = 'direct' | 'vercel_ai_gateway' | 'openrouter' | 'none';
export type GatewayKind = 'vercel_ai_gateway' | 'openrouter';

export interface ModelCatalogEntry {
  id: string;
  vendor: ModelVendor;
  inUsd: number;
  outUsd: number;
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
  Object.freeze({ id: 'gemini-2.5-pro', vendor: 'google', inUsd: 1.25, outUsd: 10.0, supportsVision: true, supportsWebGrounding: true }),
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
  return { ...UNKNOWN_MODEL_CEILING_RATE, known: false };
}

export function estimateTokenCostUsd(modelId: string, inputTokens: number, outputTokens: number): number {
  const safeIn = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const safeOut = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  const rate = resolveModelRate(modelId);
  return (safeIn * rate.inUsd + safeOut * rate.outUsd) / 1_000_000;
}

export function resolveGatewayModelSlug(modelId: string, _gateway: GatewayKind, vendor?: ModelVendor): string {
  const trimmed = modelId.trim();
  if (!trimmed) return '';
  if (trimmed.includes('/')) {
    const parts = trimmed.toLowerCase().split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error(`Invalid gateway model slug '${trimmed}'`);
    if (vendor && parts[0] !== vendor) throw new Error(`Model '${trimmed}' does not match vendor '${vendor}'`);
    return `${parts[0]}/${parts[1]}`;
  }
  const entry = getModelCatalogEntry(trimmed);
  const resolvedVendor = vendor ?? entry?.vendor;
  const canonical = entry?.id ?? trimmed.toLowerCase();
  if (resolvedVendor === 'anthropic') {
    return `anthropic/${canonical.replace(/-(4)-(\d+)(?=$|-)/, '-$1.$2')}`;
  }
  if (resolvedVendor === 'openai' || resolvedVendor === 'google') {
    return `${resolvedVendor}/${canonical}`;
  }
  return canonical;
}
