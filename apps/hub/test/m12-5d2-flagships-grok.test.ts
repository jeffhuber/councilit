import { describe, expect, it } from 'vitest';
import {
  createCouncil,
  estimateTokenCostUsd,
  HOSTED_DEFAULT_MODELS,
  HOSTED_THOROUGH_MODELS,
  resolveGatewayModelSlug,
  resolveModelRate,
  resolveValidModelIdForVendor,
  XAI_CEILING_FLOOR,
} from '@councilit/shared';
import { assessChairReadiness, resolveAutonomousPanelAndChair } from '../src/byoo.js';
import { HostedCloudSeatRunner } from '../src/cloud-seats.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Milestone 12.5d-2: Flagship Thorough Defaults, Open Model Catalog & Native xAI (Grok) Seats', () => {
  it('accepts & normalizes vendor-matched future models, strips prefixes, and applies GPT-5.4 long-context & xAI rates', () => {
    expect(resolveValidModelIdForVendor('claude-opus-5-6', 'anthropic')).toBe('claude-opus-5-6');
    expect(resolveValidModelIdForVendor('anthropic/claude-opus-5-6', 'anthropic')).toBe('claude-opus-5-6');
    expect(resolveValidModelIdForVendor('openai/gpt-5.4', 'openai')).toBe('gpt-5.4');
    expect(resolveValidModelIdForVendor('google/gemini-3.0-pro', 'google')).toBe('gemini-3.0-pro');
    expect(resolveValidModelIdForVendor('x-ai/grok-4.7', 'xai')).toBe('grok-4.7');
    expect(resolveValidModelIdForVendor('gpt-4.1', 'anthropic')).toBeNull();
    expect(resolveValidModelIdForVendor('nonexistent-model', 'anthropic')).toBeNull();

    expect(resolveGatewayModelSlug('claude-opus-5-6', 'openrouter', 'anthropic')).toBe('anthropic/claude-opus-5.6');
    expect(resolveGatewayModelSlug('grok-4', 'openrouter', 'xai')).toBe('x-ai/grok-4');
    expect(resolveGatewayModelSlug('grok-4', 'vercel_ai_gateway', 'xai')).toBe('xai/grok-4');

    expect(resolveModelRate('grok-4')).toEqual({ inUsd: 3.0, outUsd: 15.0, known: true });
    expect(resolveModelRate('grok-4.7')).toEqual({ ...XAI_CEILING_FLOOR, known: false });
    expect(estimateTokenCostUsd('gpt-5.4', 100_000, 10_000)).toBeCloseTo(0.4, 6);
    expect(estimateTokenCostUsd('gpt-5.4', 300_000, 10_000)).toBeCloseTo(1.725, 6);
    expect(estimateTokenCostUsd('gemini-2.5-pro', 100_000, 10_000)).toBeCloseTo(0.225, 6);
    expect(estimateTokenCostUsd('gemini-2.5-pro', 250_000, 10_000)).toBeCloseTo(0.775, 6);
  });

  it('upgrades defaults to HOSTED_THOROUGH_MODELS on thorough councils, enforces >=600s thorough leases & assesses xAI Chairs', async () => {
    const store = new MemoryCouncilStore();
    const runner = new HostedCloudSeatRunner(store, () => undefined, { anthropicApiKey: 'a', openaiApiKey: 'o', geminiApiKey: 'g', xaiApiKey: 'x' });
    const quickModels = await runner.getEffectiveModels('personal', false);
    expect(quickModels.anthropic).toBe(HOSTED_DEFAULT_MODELS.anthropic);
    expect(quickModels.openai).toBe(HOSTED_DEFAULT_MODELS.openai);
    expect(quickModels.google).toBe(HOSTED_DEFAULT_MODELS.google);

    const thoroughModels = await runner.getEffectiveModels('personal', true);
    expect(thoroughModels.anthropic).toBe(HOSTED_THOROUGH_MODELS.anthropic);
    expect(thoroughModels.openai).toBe(HOSTED_THOROUGH_MODELS.openai);
    expect(thoroughModels.google).toBe(HOSTED_THOROUGH_MODELS.google);

    const now = new Date('2026-12-31T00:00:00.000Z');
    const thoroughCouncil = createCouncil(
      {
        workspaceId: 'personal',
        title: 'Thorough Lease Check',
        problem: 'Verify thorough leases outlive 300s hosted timeout.',
        deliberationDepth: 'thorough',
        allowPaidCloudSeats: true,
        budgetCapUsd: 10,
        chairSeatId: 'hub-chair',
        seats: [
          { seatId: 'hub-chair', displayName: 'Chair', vendor: 'xai', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
          { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
        ],
      },
      now,
    );
    const leaseMs = Date.parse(thoroughCouncil.assignments[0]!.leaseExpiresAt) - now.getTime();
    expect(leaseMs).toBeGreaterThanOrEqual(600_000);

    const chairReady = assessChairReadiness({
      chairSeat: thoroughCouncil.seats[0]!,
      allowPaidCloudSeats: true,
      capabilities: {
        runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
        hostedProviders: runner.getConfiguredProviders(),
        xaiConfigured: runner.isVendorConfigured('xai'),
        hasDevinWebhook: false,
      },
    });
    expect(chairReady.ready).toBe(true);
    expect(chairReady.blockerCode).toBe('NONE');
  });

  it('executes hosted xAI (Grok) directly (parsing cost_in_usd_ticks + reasoning tokens) and via OpenRouter, and sends low effort for quick GPT-5.4', async () => {
    const store = new MemoryCouncilStore();
    const council = createCouncil({
      workspaceId: 'personal',
      title: 'Gate Hardware Comparison with Grok',
      problem: 'Compare hydraulic vs electromechanical gate operators.',
      deliberationDepth: 'quick',
      allowPaidCloudSeats: true,
      budgetCapUsd: 10,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'openai', modelId: 'gpt-5.4', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'grok-cloud', displayName: 'Grok (xAI)', vendor: 'xai', wakeMode: 'byok_api', role: 'proposer' },
        { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-5.4', wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    await store.saveCouncil(council);

    const seenUrls: string[] = [];
    const seenModels: string[] = [];
    const seenEfforts: string[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      const b = JSON.parse(String(init?.body ?? '{}')) as { model?: string; reasoning_effort?: string; messages?: Array<{ content?: string }> };
      seenUrls.push(u);
      if (b.model) seenModels.push(b.model);
      if (b.reasoning_effort) seenEfforts.push(b.reasoning_effort);
      if (u.includes('api.x.ai')) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ summary: 'Grok pick', body: 'Hydraulic wins for rain resistance.' }) } }],
            usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1700, completion_tokens_details: { reasoning_tokens: 500 }, cost_in_usd_ticks: 123_456_789 },
          }),
          { status: 200 },
        );
      }
      const isChair = String(b.messages?.[0]?.content ?? '').includes('Built-in Hub Chair');
      const content = isChair
        ? JSON.stringify({ markdown: '# Rec\nHydraulic operator.', whatCouldChange: 'Budget', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', dispositions: [] })
        : JSON.stringify({ summary: 'OpenAI pick', body: 'Electromechanical is easier to service.' });
      return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 40 } }), { status: 200 });
    };

    const runner = new HostedCloudSeatRunner(store, () => undefined, {
      openaiApiKey: 'o-key',
      openaiModel: 'gpt-5.4',
      xaiApiKey: 'x-key',
      fetchImpl: mockFetch,
    });
    const res = await runner.dispatchForCouncil(council.id);
    expect(res.ranProposers).toBe(2);
    expect(res.ranChair).toBe(true);
    expect(seenUrls.some((u) => u.includes('api.x.ai/v1/chat/completions'))).toBe(true);
    expect(seenModels).toContain('grok-4');
    expect(seenModels).toContain('gpt-5.4');
    expect(seenEfforts.length).toBeGreaterThan(0);
    expect(seenEfforts.every((e) => e === 'low')).toBe(true);
    const updated = await store.getCouncil(council.id);
    expect(updated?.seatMetrics['grok-cloud']?.costUsd).toBeCloseTo(0.0123456789, 8);
    expect(updated?.spentUsd).toBeGreaterThanOrEqual(0.0123456789);

    // Also verify unbundled xAI reasoning_tokens are included in token-based fallback cost when cost_in_usd_ticks is absent
    const fallbackCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'Grok Reasoning Fallback Cost',
      problem: 'Check reasoning token billing.',
      deliberationDepth: 'quick',
      allowPaidCloudSeats: true,
      budgetCapUsd: 10,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'xai', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'grok-r', displayName: 'Grok R', vendor: 'xai', wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    await store.saveCouncil(fallbackCouncil);
    const fbRunner = new HostedCloudSeatRunner(store, () => undefined, {
      xaiApiKey: 'x-key',
      fetchImpl: async (_url, init) => {
        const b = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
        const isChair = String(b.messages?.[0]?.content ?? '').includes('Built-in Hub Chair');
        const content = isChair
          ? JSON.stringify({ markdown: '# Rec', whatCouldChange: 'None', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', dispositions: [] })
          : JSON.stringify({ summary: 'Grok R', body: 'With reasoning.' });
        return new Response(
          JSON.stringify({
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 100_000, completion_tokens: 20_000, total_tokens: 170_000, completion_tokens_details: { reasoning_tokens: 50_000 } },
          }),
          { status: 200 },
        );
      },
    });
    await fbRunner.dispatchForCouncil(fallbackCouncil.id);
    const fbUpdated = await store.getCouncil(fallbackCouncil.id);
    // grok-4: 100k in ($0.30) + (20k + 50k) out ($1.05) = $1.35 (would be $0.60 without reasoning tokens)
    expect(fbUpdated?.seatMetrics['grok-r']?.costUsd).toBeCloseTo(1.35, 4);

    // Also exercise OpenRouter routing for xAI (x-ai/grok-4)
    const orCouncil = createCouncil({
      workspaceId: 'personal',
      title: 'OpenRouter Grok Check',
      problem: 'Check OpenRouter routing for xai seat.',
      deliberationDepth: 'quick',
      allowPaidCloudSeats: true,
      budgetCapUsd: 10,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'openai', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'grok-or', displayName: 'Grok OR', vendor: 'xai', wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    await store.saveCouncil(orCouncil);
    const orUrls: string[] = [];
    const orModels: string[] = [];
    const orRunner = new HostedCloudSeatRunner(store, () => undefined, {
      openRouterApiKey: 'or-key',
      fetchImpl: async (url, init) => {
        orUrls.push(String(url));
        const b = JSON.parse(String(init?.body ?? '{}')) as { model?: string; messages?: Array<{ content?: string }> };
        if (b.model) orModels.push(b.model);
        const isChair = String(b.messages?.[0]?.content ?? '').includes('Built-in Hub Chair');
        const content = isChair
          ? JSON.stringify({ markdown: '# OR Rec', whatCouldChange: 'None', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', dispositions: [] })
          : JSON.stringify({ summary: 'OR Grok', body: 'Routed via OpenRouter.' });
        return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 40, cost: 0.002 } }), { status: 200 });
      },
    });
    const orRes = await orRunner.dispatchForCouncil(orCouncil.id);
    expect(orRes.ranProposers).toBe(1);
    expect(orRes.ranChair).toBe(true);
    expect(orUrls.some((u) => u.includes('openrouter.ai/api/v1/chat/completions'))).toBe(true);
    expect(orModels).toContain('x-ai/grok-4');

    // Auto-panel wiring: xaiAutoEnabled (direct XAI_API_KEY) adds grok-cloud as 4th hosted proposer
    const planWithGrok = resolveAutonomousPanelAndChair({
      panel: 'hosted_cloud',
      allowPaidCloudSeats: true,
      capabilities: {
        runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
        hostedProviders: { anthropic: true, openai: true, google: true },
        xaiConfigured: true,
        xaiAutoEnabled: true,
        xaiModel: 'grok-4',
        hasDevinWebhook: false,
      },
    });
    expect(planWithGrok.seats.filter((s) => s.role === 'proposer').map((s) => s.vendor)).toEqual(['anthropic', 'openai', 'google', 'xai']);
    const planWithoutDirectXai = resolveAutonomousPanelAndChair({
      panel: 'hosted_cloud',
      allowPaidCloudSeats: true,
      capabilities: {
        runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
        hostedProviders: { anthropic: true, openai: true, google: true },
        xaiConfigured: true,
        xaiAutoEnabled: false,
        hasDevinWebhook: false,
      },
    });
    expect(planWithoutDirectXai.seats.filter((s) => s.role === 'proposer').map((s) => s.vendor)).toEqual(['anthropic', 'openai', 'google']);
  });
});
