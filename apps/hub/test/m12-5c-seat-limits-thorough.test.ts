import { describe, expect, it } from 'vitest';
import { createCouncil } from '@councilit/shared';
import { buildCouncilCompletionContract } from '../src/byoo.js';
import { HostedCloudSeatRunner } from '../src/cloud-seats.js';
import { callAnthropicProvider } from '../src/providers/anthropic.js';
import { callGatewayProvider } from '../src/providers/gateway.js';
import { callGeminiProvider } from '../src/providers/gemini.js';
import { buildOpenAiResponseFormat, callOpenAiProvider } from '../src/providers/openai.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Milestone 12.5c: Seat-Declared Limitations & Unthrottled Thorough Reasoning', () => {
  it('unlocks full thinking/reasoning and expanded web search on thorough councils while keeping quick fast', async () => {
    const captured: Record<string, Record<string, unknown>> = {};
    const makeFetch = (key: string, payload: unknown): typeof fetch => async (_url, init) => {
      captured[key] = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify(payload), { status: 200 });
    };
    const common = {
      apiKey: 'test-key',
      systemPrompt: 'Sys',
      userPrompt: 'Analyze thoroughly',
      maxOutputTokens: 4096,
      fallbackInputTokens: 500,
      images: [],
      useWebSearch: true,
      thorough: true,
      signal: AbortSignal.timeout(5000),
      stripWebGroundingNote: (p: string) => p,
      estimateFallbackCostUsd: () => 0.02,
    };

    await callAnthropicProvider({
      ...common,
      modelId: 'claude-sonnet-4-6',
      fetchImpl: makeFetch('anthropic', { content: [{ type: 'tool_use', name: 'emit_proposal', input: { summary: 's', body: 'b' } }], usage: { input_tokens: 50, output_tokens: 50 } }),
      tool: { name: 'emit_proposal', description: 'test', input_schema: { type: 'object', properties: {}, required: [] } },
    });
    expect((captured.anthropic!.tools as Array<{ max_uses?: number }>)[0]?.max_uses).toBe(8);

    await callOpenAiProvider({
      ...common,
      modelId: 'gpt-5.4-mini',
      fetchImpl: makeFetch('openai', { status: 'completed', output_text: '{"summary":"s","body":"b"}', output: [], usage: { input_tokens: 50, output_tokens: 50 } }),
      responseFormat: buildOpenAiResponseFormat('proposer', false),
    });
    expect(captured.openai!.reasoning).toEqual({ effort: 'medium' });
    expect(captured.openai!.max_tool_calls).toBe(8);

    const geminiRes = await callGeminiProvider({
      ...common,
      modelId: 'gemini-2.5-pro',
      fetchImpl: makeFetch('gemini', {
        candidates: [{ content: { parts: [{ text: '{"summary":"s","body":"b"}' }] } }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 50, thoughtsTokenCount: 400 },
      }),
      responseSchema: { type: 'OBJECT', properties: {} },
    });
    expect((captured.gemini!.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingBudget: 4096 });
    expect(geminiRes.outputTokens).toBe(450);

    await callGatewayProvider('openrouter', 'openai', {
      ...common,
      modelId: 'gpt-5.4-mini',
      fetchImpl: makeFetch('openrouter', { choices: [{ message: { content: '{"summary":"s","body":"b"}' } }], usage: { prompt_tokens: 50, completion_tokens: 50 } }),
    }, 'proposer', false);
    expect(captured.openrouter!.plugins).toEqual([{ id: 'web', max_results: 8 }]);
  });

  it('records UNSUPPORTED_MEDIA limitation on first delivery when an attachment has no readable payload', async () => {
    const store = new MemoryCouncilStore();
    const council = createCouncil({
      workspaceId: 'personal',
      title: 'Unreadable Attachment Test',
      problem: 'Check first-delivery limitation recording.',
      deliberationDepth: 'quick',
      allowPaidCloudSeats: true,
      budgetCapUsd: 10,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'google', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    council.attachments = [
      { id: 'att_missing', filename: 'missing.bin', mimeType: 'application/octet-stream', sizeBytes: 100, sha256: 'abc', uploadedBySeatId: 'owner', createdAt: new Date().toISOString() },
    ];
    await store.saveCouncil(council);

    const mockFetch: typeof fetch = async (url) => {
      if (String(url).includes('api.openai.com')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 's', body: 'b' }) } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ markdown: '# Rec', whatCouldChange: 'x', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', dispositions: [] }) }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 30 } }), { status: 200 });
    };
    const runner = new HostedCloudSeatRunner(store, () => undefined, { openaiApiKey: 'o-key', geminiApiKey: 'g-key', fetchImpl: mockFetch });
    await runner.dispatchForCouncil(council.id);
    const updated = (await store.getCouncil(council.id))!;
    expect(updated.seatLimitations?.['cloud-openai']?.[0]).toMatchObject({
      code: 'UNSUPPORTED_MEDIA',
      disposition: 'degraded_fallback',
      attachmentIds: ['att_missing'],
    });
  });

  it('records structured SeatLimitation when one provider rejects for page/size limits while other seats proceed', async () => {
    const store = new MemoryCouncilStore();
    const council = createCouncil({
      workspaceId: 'personal',
      title: '150-Page Gate Spec',
      problem: 'Evaluate full 150-page technical manual.',
      deliberationDepth: 'quick',
      allowPaidCloudSeats: true,
      budgetCapUsd: 10,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'google', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'byok_api', role: 'proposer' },
        { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'byok_api', role: 'proposer' },
        { seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    await store.saveCouncil(council);

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      const b = String(init?.body ?? '');
      if (u.includes('api.anthropic.com')) {
        return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'PDF has too many pages (maximum 100 pages)' } }), { status: 400 });
      }
      if (u.includes('api.openai.com')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'OpenAI proposal', body: 'Detailed OpenAI analysis.' }) } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }), { status: 200 });
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const isChair = b.includes('Built-in Hub Chair');
        const txt = isChair
          ? JSON.stringify({ markdown: '# Recommendation\nUse Option A.', whatCouldChange: 'Budget', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', dispositions: [] })
          : JSON.stringify({ summary: 'Gemini proposal', body: 'Detailed Gemini analysis.' });
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: txt }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 60 } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const runner = new HostedCloudSeatRunner(store, () => undefined, {
      anthropicApiKey: 'a-key',
      openaiApiKey: 'o-key',
      geminiApiKey: 'g-key',
      fetchImpl: mockFetch,
    });
    const res = await runner.dispatchForCouncil(council.id);
    expect(res.ranProposers).toBe(2);
    expect(res.ranChair).toBe(true);

    const finalCouncil = (await store.getCouncil(council.id))!;
    expect(finalCouncil.status).toBe('ready_to_accept');
    expect(finalCouncil.seatLimitations?.['cloud-claude']?.[0]).toMatchObject({
      seatId: 'cloud-claude',
      vendor: 'anthropic',
      code: 'PROVIDER_PAGE_LIMIT',
      disposition: 'declined_participation',
    });

    const contract = buildCouncilCompletionContract({
      council: finalCouncil,
      warRoomBaseUrl: 'https://councilit.ai',
      capabilities: { runner: { online: false, capabilities: null }, hostedProviders: { anthropic: true, openai: true, google: true }, hasDevinWebhook: false },
      includeChairDiagnostics: true,
    });
    expect(contract.evidenceVerification.seatLimitations['cloud-claude']?.[0]?.code).toBe('PROVIDER_PAGE_LIMIT');
  });
});
