import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil, estimateTokenCostUsd, HOSTED_DEFAULT_MODELS } from '@councilit/shared';
import { HostedCloudSeatRunner } from '../src/cloud-seats.js';
import { stripAnthropicCiteTags } from '../src/providers/anthropic.js';
import { callGatewayProvider, OPENROUTER_URL, VERCEL_AI_GATEWAY_URL } from '../src/providers/gateway.js';
import { runHostedProviderSmoke } from '../src/provider-smoke.js';
import { deriveHkdfKey } from '../src/secrets.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

const buildCouncil = (opts: { id: string; enableWebGrounding?: boolean; dataClass?: 'public' | 'personal_nonsensitive' | 'confidential' }) =>
  createCouncil({
    id: opts.id, workspaceId: 'personal', title: 'Gateway Mode Test', problem: 'Evaluate options under $200/mo.',
    budgetCapUsd: 2, allowPaidCloudSeats: true, enableWebGrounding: opts.enableWebGrounding ?? false,
    dataClass: opts.dataClass ?? 'personal_nonsensitive', chairSeatId: 'hub-chair',
    seats: [
      { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'hosted-chair', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
      { seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'hosted-claude', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'hosted-openai', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      { seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', modelId: 'hosted-gemini', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
    ],
  });

const chatOk = (content: string, usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number }) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }], ...(usage ? { usage } : {}) }), { status: 200 });

const chairOrProposer = (body: { messages?: Array<{ content?: string }> }, summary: string) =>
  String(body.messages?.[0]?.content ?? '').includes('Built-in Hub Chair')
    ? JSON.stringify({ markdown: `# ${summary}`, whatCouldChange: 'Facts', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', dispositions: [] })
    : JSON.stringify({ summary, body: 'Concise analysis.' });

describe('Single-Key Gateway Mode (Vercel AI Gateway / OpenRouter)', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('routes all 3 vendors via Vercel AI Gateway, preserves canonical modelId, falls back on 400 json_schema, enforces paid opt-in, and exposes sources on API', async () => {
    const calls: Array<{ url: string; auth: string; model: string; rfType: string }> = [];
    let anthropic400Once = true;
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; response_format?: { type?: string }; messages?: Array<{ content?: string }> };
      calls.push({ url: String(input), auth: headers.Authorization ?? '', model: body.model ?? '', rfType: body.response_format?.type ?? '' });
      if (body.model === 'anthropic/claude-sonnet-4.6' && anthropic400Once && body.response_format?.type === 'json_schema') {
        anthropic400Once = false;
        return new Response(JSON.stringify({ error: { message: 'json_schema unsupported' } }), { status: 400 });
      }
      return chatOk(chairOrProposer(body, `Pick by ${body.model}`), { prompt_tokens: 1000, completion_tokens: 200 });
    };

    hub = createHubApp({
      store: new MemoryCouncilStore(), publicBaseUrl: 'http://127.0.0.1:0', masterSecret: 'gateway-test-master-secret-32bytes',
      cloudProviders: { anthropicApiKey: '', openaiApiKey: '', geminiApiKey: '', aiGatewayApiKey: 'vck_secret_gateway_123456', openRouterApiKey: 'sk-or-unused-999999', fetchImpl: mockFetch },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const ownerHeaders = { Authorization: `Bearer ${deriveHkdfKey('gateway-test-master-secret-32bytes', 'councilit:owner-bootstrap:v1', 'base64url')}` };

    const caps = (await (await fetch(`${baseUrl}/api/capabilities`, { headers: ownerHeaders })).json()) as { hostedProviders: Record<string, boolean>; hostedProviderSources: Record<string, string> };
    expect(caps.hostedProviders).toEqual({ anthropic: true, openai: true, google: true });
    expect(caps.hostedProviderSources).toEqual({ anthropic: 'vercel_ai_gateway', openai: 'vercel_ai_gateway', google: 'vercel_ai_gateway' });
    const settingsText = await (await fetch(`${baseUrl}/api/settings?workspace=personal`, { headers: ownerHeaders })).text();
    expect(settingsText).not.toContain('vck_secret_gateway_123456');
    expect((JSON.parse(settingsText) as { hostedProviderSources: Record<string, string> }).hostedProviderSources).toEqual(caps.hostedProviderSources);

    const unpaid = buildCouncil({ id: 'CI-GW-UNPAID' });
    unpaid.allowPaidCloudSeats = false;
    await hub.store.saveCouncil(unpaid);
    expect((await hub.cloudSeats.dispatchForCouncil(unpaid.id)).skipped).toBe('paid_seats_not_opted_in');
    expect(calls).toHaveLength(0);

    const council = buildCouncil({ id: 'CI-GW-VERCEL' });
    await hub.store.saveCouncil(council);
    expect(await hub.cloudSeats.dispatchForCouncil(council.id)).toEqual({ ranProposers: 3, ranChair: true });
    expect(calls.every((c) => c.url === VERCEL_AI_GATEWAY_URL && c.auth === 'Bearer vck_secret_gateway_123456')).toBe(true);
    expect(calls.map((c) => c.model)).toEqual(expect.arrayContaining(['anthropic/claude-sonnet-4.6', 'openai/gpt-4.1-mini', 'google/gemini-2.5-flash']));
    expect(calls.some((c) => c.model === 'anthropic/claude-sonnet-4.6' && c.rfType === 'json_object')).toBe(true);

    const updated = (await hub.store.getCouncil(council.id))!;
    expect(updated.status).toBe('ready_to_accept');
    expect(updated.seatMetrics['cloud-claude'].modelId).toBe(HOSTED_DEFAULT_MODELS.anthropic);
    expect(updated.seatMetrics['cloud-openai'].modelId).toBe(HOSTED_DEFAULT_MODELS.openai);
    expect(updated.seatMetrics['cloud-gemini'].modelId).toBe(HOSTED_DEFAULT_MODELS.google);
  });

  it('routes via OpenRouter with headers, usage.cost preference, web plugins + 400 fallback, and disables plugins for confidential councils', async () => {
    const store = new MemoryCouncilStore();
    const seen: Array<{ url: string; referer?: string; title?: string; plugins?: unknown; prompt: string }> = [];
    let failFirstWeb = true;
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? '{}')) as { plugins?: unknown; messages?: Array<{ content?: string }> };
      seen.push({ url: String(input), referer: headers['HTTP-Referer'], title: headers['X-Title'], plugins: body.plugins, prompt: String(body.messages?.[1]?.content ?? '') });
      if (body.plugins && failFirstWeb) {
        failFirstWeb = false;
        return new Response(JSON.stringify({ error: { message: 'web plugin unsupported' } }), { status: 400 });
      }
      return chatOk(chairOrProposer(body, 'OpenRouter pick'), { prompt_tokens: 500, completion_tokens: 100, cost: 0.0125 });
    };

    const runner = new HostedCloudSeatRunner(store, () => {}, {
      anthropicApiKey: '', openaiApiKey: '', geminiApiKey: '', aiGatewayApiKey: '', openRouterApiKey: 'sk-or-v1-secret-123456', fetchImpl: mockFetch,
    });
    expect(runner.getProviderSources()).toEqual({ anthropic: 'openrouter', openai: 'openrouter', google: 'openrouter' });

    const grounded = buildCouncil({ id: 'CI-GW-OR-WEB', enableWebGrounding: true, dataClass: 'personal_nonsensitive' });
    await store.saveCouncil(grounded);
    await runner.dispatchForCouncil(grounded.id);
    expect(seen.every((s) => s.url === OPENROUTER_URL && s.referer === 'https://councilit.ai' && s.title === 'Council It')).toBe(true);
    expect(seen.some((s) => Array.isArray(s.plugins) && (s.plugins as Array<{ id: string }>)[0].id === 'web')).toBe(true);
    expect(seen.some((s) => !s.plugins && s.prompt.includes('Live web search is unavailable for this request'))).toBe(true);
    expect((await store.getCouncil(grounded.id))!.spentUsd).toBeCloseTo(0.05, 6);

    seen.length = 0;
    const confidential = buildCouncil({ id: 'CI-GW-OR-CONF', enableWebGrounding: true, dataClass: 'confidential' });
    await store.saveCouncil(confidential);
    await runner.dispatchForCouncil(confidential.id);
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(seen.every((s) => s.plugins === undefined)).toBe(true);

    const res = await callGatewayProvider('openrouter', 'openai', {
      apiKey: 'sk-or-v1-secret-123456', modelId: 'gpt-4.1-mini', systemPrompt: 'sys', userPrompt: 'usr', maxOutputTokens: 200,
      fallbackInputTokens: 100, images: [], useWebSearch: true, signal: AbortSignal.timeout(5000), stripWebGroundingNote: (p) => p,
      estimateFallbackCostUsd: () => 0.5, fetchImpl: async () => chatOk('{"summary":"ok","body":"ok"}', { prompt_tokens: 1000, completion_tokens: 500 }),
    }, 'proposal', false);
    expect(res.costUsd).toBeCloseTo(estimateTokenCostUsd('gpt-4.1-mini', 1000, 500) + 0.02, 8);
  });

  it('enforces direct-key precedence over gateway and redacts gateway keys in runHostedProviderSmoke errors', async () => {
    const store = new MemoryCouncilStore();
    const urls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      urls.push(String(input));
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
      return chatOk(chairOrProposer(body, 'Seat pick'), { prompt_tokens: 100, completion_tokens: 50 });
    };

    const runner = new HostedCloudSeatRunner(store, () => {}, {
      anthropicApiKey: '', openaiApiKey: 'sk-direct-openai-123456', geminiApiKey: '', aiGatewayApiKey: '', openRouterApiKey: 'sk-or-fallback-654321', fetchImpl: mockFetch,
    });
    expect(runner.getProviderSources()).toEqual({ anthropic: 'openrouter', openai: 'direct', google: 'openrouter' });
    const council = buildCouncil({ id: 'CI-GW-PRECEDENCE' });
    await store.saveCouncil(council);
    expect(await runner.dispatchForCouncil(council.id)).toEqual({ ranProposers: 3, ranChair: true });
    expect(urls.filter((u) => u.startsWith('https://api.openai.com/'))).toHaveLength(1);
    expect(urls.filter((u) => u === OPENROUTER_URL)).toHaveLength(3);

    const smoke = await runHostedProviderSmoke({
      openaiApiKey: 'sk-direct-openai-123456', aiGatewayApiKey: 'vck_leak_me_12345678', openRouterApiKey: 'sk-or-leak-me-87654321',
      models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash' },
      fetchImpl: async (input) =>
        String(input).includes('api.openai.com')
          ? chatOk('{"ok":true,"summary":"ok"}')
          : new Response(JSON.stringify({ error: { message: 'denied vck_leak_me_12345678 and sk-or-leak-me-87654321' } }), { status: 401 }),
    });
    const byVendor = Object.fromEntries(smoke.map((r) => [r.provider, r]));
    expect(byVendor.openai).toMatchObject({ ok: true, source: 'direct' });
    expect(byVendor.anthropic).toMatchObject({ ok: false, source: 'vercel_ai_gateway' });
    expect(byVendor.google).toMatchObject({ ok: false, source: 'vercel_ai_gateway' });
    expect(byVendor.anthropic.detail).toContain('[REDACTED]');
    expect(byVendor.anthropic.detail).not.toContain('vck_leak_me_12345678');
    expect(byVendor.anthropic.detail).not.toContain('sk-or-leak-me-87654321');

    // Regression: Vercel AI Gateway grounding smoke fails closed & truncated gateway errors still redact full key
    const gwGround = await runHostedProviderSmoke({
      aiGatewayApiKey: 'vck_leak_me_12345678', models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash' },
      grounding: true, fetchImpl: async () => chatOk('{"ok":true,"summary":"ok"}'),
    });
    expect(gwGround.every((r) => !r.ok && /grounding is not supported/i.test(r.detail))).toBe(true);
    await expect(callGatewayProvider('vercel_ai_gateway', 'openai', {
      apiKey: 'vck_long_secret_key_9876543210', modelId: 'gpt-4.1-mini', systemPrompt: 's', userPrompt: 'u', maxOutputTokens: 64,
      fallbackInputTokens: 10, images: [], useWebSearch: false, signal: AbortSignal.timeout(5000), stripWebGroundingNote: (p) => p,
      estimateFallbackCostUsd: () => 0.1, fetchImpl: async () => new Response(JSON.stringify({ error: { message: `${'x'.repeat(125)} vck_long_secret_key_9876543210` } }), { status: 401 }),
    }, 'proposal', false)).rejects.toThrow(/^Vercel AI Gateway HTTP 401 \(x+ \[REDACTED\]\)$/);
  });

  it('probes xai in runHostedProviderSmoke (failing closed on grounding) and strips Anthropic <cite index="..."> tags cleanly', async () => {
    const smoke = await runHostedProviderSmoke({
      xaiApiKey: 'xai-secret-key-99887766',
      models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash', xai: 'grok-4' },
      fetchImpl: async (input) =>
        String(input).includes('api.x.ai')
          ? chatOk('{"ok":true,"summary":"ok"}')
          : new Response('unexpected', { status: 500 }),
    });
    const xaiResult = smoke.find((r) => r.provider === 'xai');
    expect(xaiResult).toMatchObject({ ok: true, source: 'direct', model: 'grok-4' });

    const xaiGrounding = await runHostedProviderSmoke({
      xaiApiKey: 'xai-secret-key-99887766',
      models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash', xai: 'grok-4' },
      grounding: true,
      fetchImpl: async () => chatOk('{"ok":true,"summary":"ok"}'),
    });
    expect(xaiGrounding.find((r) => r.provider === 'xai')).toMatchObject({
      ok: false,
      source: 'direct',
      detail: expect.stringMatching(/grounding is not supported/i),
    });

    const xaiBad = await runHostedProviderSmoke({
      xaiApiKey: 'xai-secret-key-99887766',
      models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash', xai: 'grok-4' },
      fetchImpl: async () => chatOk('Here is JSON: {"ok":true,"summary":"ok"}'),
    });
    expect(xaiBad.find((r) => r.provider === 'xai')).toMatchObject({ ok: false, detail: 'Invalid structured JSON output' });

    const xaiViaGw = await runHostedProviderSmoke({
      openRouterApiKey: 'sk-or-xai-secret-123456',
      models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash', xai: 'grok-4' },
      fetchImpl: async () => chatOk('{"ok":true,"summary":"ok"}'),
    });
    expect(xaiViaGw.find((r) => r.provider === 'xai')).toMatchObject({ ok: true, source: 'openrouter', model: 'grok-4' });

    const xaiViaGwBad = await runHostedProviderSmoke({
      openRouterApiKey: 'sk-or-xai-secret-123456',
      models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash', xai: 'grok-4' },
      fetchImpl: async () => chatOk('{"ok":true}'),
    });
    expect(xaiViaGwBad.find((r) => r.provider === 'xai')).toMatchObject({ ok: false, detail: 'Invalid structured JSON output' });

    const orGroundNoCitations = await runHostedProviderSmoke({
      openRouterApiKey: 'sk-or-xai-secret-123456',
      models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash', xai: 'grok-4' },
      grounding: true,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"ok":true,"summary":"RFC 9110"}', annotations: [{ type: 'url_citation', url_citation: { url: 'https://bad[url' } }] } }],
            citations: ['not-a-url'],
          }),
          { status: 200 },
        ),
    });
    expect(orGroundNoCitations.find((r) => r.provider === 'xai')).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/no valid web search citation URL/i),
    });

    const xaiCompletionErr = await runHostedProviderSmoke({
      xaiApiKey: 'xai-secret-key-99887766',
      models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash', xai: 'grok-4' },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{"ok":true,"summary":"ok"}' } }] }),
          { status: 200 },
        ),
    });
    expect(xaiCompletionErr.find((r) => r.provider === 'xai')).toMatchObject({
      ok: false,
      detail: 'Provider returned completion error',
    });

    const orGroundWithCitations = await runHostedProviderSmoke({
      openRouterApiKey: 'sk-or-xai-secret-123456',
      models: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-4.1-mini', google: 'gemini-2.5-flash', xai: 'grok-4' },
      grounding: true,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"ok":true,"summary":"RFC 9110"}', annotations: [{ type: 'url_citation', url_citation: { url: 'https://www.rfc-editor.org/rfc/rfc9110' } }] } }],
          }),
          { status: 200 },
        ),
    });
    expect(orGroundWithCitations.find((r) => r.provider === 'xai')).toMatchObject({ ok: true, source: 'openrouter', mode: 'grounding' });

    expect(
      stripAnthropicCiteTags({
        markdown: 'LiftMaster LA400 <cite index="1-2,3-4">is rated IP44</cite> and preserves <cite>HTML citation</cite>.',
      }),
    ).toEqual({
      markdown: 'LiftMaster LA400 is rated IP44 and preserves <cite>HTML citation</cite>.',
    });

    const protoInjected = stripAnthropicCiteTags(
      JSON.parse('{"__proto__":{"summary":"spoofed","body":"spoofed"},"body":"real"}') as Record<string, unknown>,
    );
    expect(Object.getPrototypeOf(protoInjected)).toBe(Object.prototype);
    expect(protoInjected.summary).toBeUndefined();
    expect(protoInjected.body).toBe('real');
  });
});
