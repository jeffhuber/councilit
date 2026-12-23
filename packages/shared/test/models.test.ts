import { describe, expect, it } from 'vitest';
import {
  HOSTED_DEFAULT_MODELS,
  MODEL_CATALOG,
  UNKNOWN_MODEL_CEILING_RATE,
  VENDOR_CEILING_FLOORS,
  WEB_SEARCH_FEES_USD,
  estimateTokenCostUsd,
  getModelCatalogEntry,
  resolveGatewayModelSlug,
  resolveModelRate,
  type GatewayKind,
  type HostedProviderSource,
  type ModelVendor,
} from '../src/models.js';

describe('Declarative Model Registry', () => {
  it('resolves exact known rates across all catalog models', () => {
    expect(MODEL_CATALOG.length).toBeGreaterThanOrEqual(15);
    for (const entry of MODEL_CATALOG) {
      expect(resolveModelRate(entry.id)).toEqual({ inUsd: entry.inUsd, outUsd: entry.outUsd, known: true });
    }
    expect(resolveModelRate('claude-opus-4-6')).toEqual({ inUsd: 5.0, outUsd: 25.0, known: true });
    expect(resolveModelRate('gpt-4.1-mini')).toEqual({ inUsd: 0.4, outUsd: 1.6, known: true });
    expect(resolveModelRate('gemini-2.5-flash')).toEqual({ inUsd: 0.3, outUsd: 2.5, known: true });
    expect(getModelCatalogEntry('o4-mini')?.isReasoning).toBe(true);
    expect(getModelCatalogEntry('o3')?.isReasoning).toBe(true);
  });

  it('strips dated snapshot suffixes (-YYYYMMDD and -YYYY-MM-DD) and normalizes case/whitespace', () => {
    expect(resolveModelRate('claude-sonnet-4-6-20260101')).toEqual({ inUsd: 3.0, outUsd: 15.0, known: true });
    expect(resolveModelRate('  GPT-4.1-MINI-2025-04-14  ')).toEqual({ inUsd: 0.4, outUsd: 1.6, known: true });
    expect(getModelCatalogEntry('claude-sonnet-4-6-20260101')?.id).toBe('claude-sonnet-4-6');
    expect(getModelCatalogEntry('gpt-4.1-mini-2025-04-14')?.id).toBe('gpt-4.1-mini');
  });

  it('fails closed to UNKNOWN_MODEL_CEILING_RATE for unknown or prototype-key model IDs', () => {
    for (const badId of ['custom-mystery-model', 'gpt-4.1-pro', 'constructor', 'toString', '__proto__', '', '   ']) {
      expect(resolveModelRate(badId)).toEqual({ ...UNKNOWN_MODEL_CEILING_RATE, known: false });
      expect(getModelCatalogEntry(badId)).toBeNull();
    }
    expect(UNKNOWN_MODEL_CEILING_RATE).toEqual({ inUsd: 30.0, outUsd: 120.0 });
  });

  it('computes token cost with estimateTokenCostUsd and guards non-finite or negative counts', () => {
    expect(estimateTokenCostUsd('claude-sonnet-4-6', 500_000, 200_000)).toBeCloseTo(4.5, 9);
    expect(estimateTokenCostUsd('unknown-model-x', 100_000, 50_000)).toBeCloseTo(9.0, 9);
    expect(estimateTokenCostUsd('gpt-4.1-mini', -100, Number.NaN)).toBe(0);
  });

  it('ensures all HOSTED_DEFAULT_MODELS are known catalog entries with matching vendors', () => {
    for (const vendor of ['anthropic', 'openai', 'google'] as ModelVendor[]) {
      const modelId = HOSTED_DEFAULT_MODELS[vendor];
      const entry = getModelCatalogEntry(modelId);
      expect(entry).not.toBeNull();
      expect(entry?.vendor).toBe(vendor);
      expect(resolveModelRate(modelId).known).toBe(true);
    }
    expect(VENDOR_CEILING_FLOORS).toEqual({
      anthropic: { inUsd: 15.0, outUsd: 75.0 },
      openai: { inUsd: 10.0, outUsd: 40.0 },
      google: { inUsd: 5.0, outUsd: 20.0 },
    });
    expect(WEB_SEARCH_FEES_USD).toEqual({ anthropicPerRequest: 0.01, openaiPerCall: 0.03, googlePerCall: 0.035, costBufferUsd: 0.09 });
  });

  it('resolves gateway model slugs for Vercel AI Gateway and OpenRouter without double-prefixing', () => {
    const gateways: GatewayKind[] = ['vercel_ai_gateway', 'openrouter'];
    const sources: HostedProviderSource[] = ['direct', 'vercel_ai_gateway', 'openrouter', 'none'];
    expect(sources).toHaveLength(4);
    for (const gw of gateways) {
      expect(resolveGatewayModelSlug('claude-sonnet-4-6', gw)).toBe('anthropic/claude-sonnet-4.6');
      expect(resolveGatewayModelSlug('claude-opus-4-6', gw)).toBe('anthropic/claude-opus-4.6');
      expect(resolveGatewayModelSlug('claude-haiku-4-5', gw)).toBe('anthropic/claude-haiku-4.5');
      expect(resolveGatewayModelSlug('claude-sonnet-4-5', gw)).toBe('anthropic/claude-sonnet-4.5');
      expect(resolveGatewayModelSlug('claude-opus-4-5', gw)).toBe('anthropic/claude-opus-4.5');
      expect(resolveGatewayModelSlug('claude-sonnet-4-6-20260101', gw)).toBe('anthropic/claude-sonnet-4.6');
      expect(resolveGatewayModelSlug('gpt-4.1-mini', gw)).toBe('openai/gpt-4.1-mini');
      expect(resolveGatewayModelSlug('o4-mini', gw)).toBe('openai/o4-mini');
      expect(resolveGatewayModelSlug('gemini-2.5-flash', gw)).toBe('google/gemini-2.5-flash');
      expect(resolveGatewayModelSlug('anthropic/claude-sonnet-4.6', gw)).toBe('anthropic/claude-sonnet-4.6');
      expect(resolveGatewayModelSlug('openai/gpt-4.1-mini', gw, 'openai')).toBe('openai/gpt-4.1-mini');
      expect(resolveGatewayModelSlug('claude-sonnet-4-7', gw, 'anthropic')).toBe('anthropic/claude-sonnet-4.7');
      expect(() => resolveGatewayModelSlug('openai/gpt-4.1-mini', gw, 'anthropic')).toThrow(/does not match vendor/);
      expect(() => resolveGatewayModelSlug('anthropic/foo/bar', gw, 'anthropic')).toThrow(/Invalid gateway model slug/);
      expect(resolveGatewayModelSlug('   ', gw)).toBe('');
    }
  });
});
