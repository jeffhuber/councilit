import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil, type DataClass } from '@councilit/shared';
import { HostedCloudSeatRunner } from '../src/cloud-seats.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

function makeCouncil(id: string, dataClass: DataClass = 'personal_nonsensitive', enableWebGrounding = true) {
  return createCouncil({
    id, workspaceId: 'angel', title: 'EV Lease Rates', dataClass, enableWebGrounding,
    problem: 'Compare 2026 EV lease incentives and cite primary automaker URLs.',
    budgetCapUsd: 2, allowPaidCloudSeats: true, chairSeatId: 'hub-chair',
    seats: [
      { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'h', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
      { seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'h', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'h', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      { seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', modelId: 'h', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
    ],
  });
}

function makeMockFetch(calls: Array<{ url: string; body: Record<string, unknown> }>, failSearch400 = false): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, body });
    const raw = JSON.stringify(body);
    if (failSearch400 && (url.includes('/v1/responses') || raw.includes('web_search_20250305') || raw.includes('google_search'))) {
      return new Response(JSON.stringify({ error: { message: 'tool unsupported' } }), { status: 400 });
    }
    if (url.includes('api.anthropic.com')) {
      const isChair = String(body.system ?? '').includes('Built-in Hub Chair');
      const payload = isChair
        ? { markdown: '# Brief', whatCouldChange: 'Rebate expiry', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', dispositions: [] }
        : { summary: 'Claude pick', body: 'Verified https://example.com/a' };
      return new Response(JSON.stringify({ content: [{ type: 'tool_use', name: isChair ? 'emit_chair_draft' : 'emit_proposal', input: payload }], usage: { input_tokens: 500, output_tokens: 200 } }), { status: 200 });
    }
    if (url.includes('/v1/responses')) {
      return new Response(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ summary: 'OpenAI pick', body: 'Verified https://example.com/o' }) }] }], usage: { input_tokens: 500, output_tokens: 200 } }), { status: 200 });
    }
    if (url.includes('/v1/chat/completions')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'OpenAI chat', body: 'Analysis.' }) } }], usage: { prompt_tokens: 500, completion_tokens: 200 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: 'Gemini pick', body: 'Verified https://example.com/g' }) }] } }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 200 } }), { status: 200 });
  };
}

describe('Live Web Search Grounding & Verify Crux', () => {
  const hubs: HubInstance[] = [];
  afterEach(async () => { while (hubs.length > 0) await hubs.pop()!.close(); });

  it('forces confidential enableWebGrounding=false and never sends web search tools even if tampered', async () => {
    const store = new MemoryCouncilStore();
    const council = makeCouncil('CI-WEB-CONF', 'confidential', true);
    expect(council.enableWebGrounding).toBe(false);
    council.enableWebGrounding = true; // simulate tampered persisted record
    await store.saveCouncil(council);

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const runner = new HostedCloudSeatRunner(store, () => {}, { anthropicApiKey: 'a', openaiApiKey: 'o', geminiApiKey: 'g', fetchImpl: makeMockFetch(calls) });
    const out = await runner.dispatchForCouncil(council.id);
    expect(out).toEqual({ ranProposers: 3, ranChair: true });
    for (const c of calls) {
      const raw = JSON.stringify(c.body);
      expect(c.url).not.toContain('/v1/responses');
      expect(raw).not.toMatch(/web_search_20250305|web_search_preview|google_search|webGroundingNote/);
    }
  });

  it('sends provider-native web search for Anthropic, OpenAI /v1/responses, and Gemini, and falls back on HTTP 400', async () => {
    const store = new MemoryCouncilStore();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const council = makeCouncil('CI-WEB-LIVE', 'public', true);
    await store.saveCouncil(council);
    const runner = new HostedCloudSeatRunner(store, () => {}, { anthropicApiKey: 'a', openaiApiKey: 'o', geminiApiKey: 'g', fetchImpl: makeMockFetch(calls) });
    expect(await runner.dispatchForCouncil(council.id)).toEqual({ ranProposers: 3, ranChair: true });

    const anth = calls.find((c) => c.url.includes('api.anthropic.com'))!;
    expect((anth.body.tools as Array<Record<string, unknown>>)[0]).toMatchObject({ type: 'web_search_20250305', name: 'web_search', max_uses: 3 });
    expect(anth.body.tool_choice).toEqual({ type: 'auto' });
    expect(JSON.stringify(anth.body)).toContain('webGroundingNote');
    const oai = calls.find((c) => c.url.includes('/v1/responses'))!;
    expect(oai.body.tools).toEqual([{ type: 'web_search_preview' }]);
    expect((oai.body.text as { format: { type: string } }).format.type).toBe('json_schema');
    const gem = calls.find((c) => c.url.includes('generativelanguage.googleapis.com'))!;
    expect(gem.body.tools).toEqual([{ google_search: {} }]);
    expect((gem.body.generationConfig as Record<string, unknown>).responseSchema).toBeUndefined();
    const afterLive = (await store.getCouncil(council.id))!;
    expect(afterLive.spentUsd ?? 0).toBeGreaterThanOrEqual(0.09);

    // Graceful HTTP 400 fallback across all 3 providers (must strip live search claim)
    const fbCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fb = makeCouncil('CI-WEB-400', 'personal_nonsensitive', true);
    await store.saveCouncil(fb);
    const fbRunner = new HostedCloudSeatRunner(store, () => {}, { anthropicApiKey: 'a', openaiApiKey: 'o', geminiApiKey: 'g', fetchImpl: makeMockFetch(fbCalls, true) });
    expect(await fbRunner.dispatchForCouncil(fb.id)).toEqual({ ranProposers: 3, ranChair: true });
    expect(fbCalls.some((c) => c.url.includes('/v1/responses'))).toBe(true);
    const oaiFallback = fbCalls.find((c) => c.url.includes('/v1/chat/completions'))!;
    expect(JSON.stringify(oaiFallback.body)).not.toContain('Live web search is enabled');
    expect(fbCalls.find((c) => c.url.includes('api.anthropic.com') && !JSON.stringify(c.body).includes('web_search_20250305'))!.body.tool_choice).toMatchObject({ type: 'tool' });
    const gemFallback = fbCalls.find((c) => c.url.includes('generativelanguage.googleapis.com') && !c.body.tools)!;
    expect((gemFallback.body.generationConfig as Record<string, unknown>).responseMimeType).toBe('application/json');
  });

  it('POST /api/councils/:id/verify-crux enforces confidential 403, paused/closed 409, and re-opens needs_evidence', async () => {
    const hub = createHubApp({ ownerAdminKey: 'owner-secret', runnerSecret: 'runner-secret' });
    hubs.push(hub);
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as { port: number }).port}`;
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };

    const conf = makeCouncil('CI-VC-CONF', 'confidential', false);
    conf.status = 'needs_evidence';
    await hub.store.saveCouncil(conf);
    const confRes = await fetch(`${base}/api/councils/${conf.id}/verify-crux`, { method: 'POST', headers, body: '{}' });
    expect(confRes.status).toBe(403);
    expect(((await confRes.json()) as { error: string }).error).toContain('confidential');

    const ev = makeCouncil('CI-VC-OK', 'personal_nonsensitive', false);
    ev.allowPaidCloudSeats = false;
    ev.status = 'needs_evidence';
    ev.drafts.push({
      version: 1, councilId: ev.id, briefRevision: 1, chairSeatId: 'hub-chair', markdown: '# Draft v1',
      whatCouldChange: 'Confirm 2026 California EV rebate eligibility.', versionNote: 'v1',
      draftHash: 'sha256:v1cruxhash', dispositions: [], gateOutcomeHint: 'needs_evidence', createdAt: new Date().toISOString(),
    });
    await hub.store.saveCouncil(ev);

    const okRes = await fetch(`${base}/api/councils/${ev.id}/verify-crux`, { method: 'POST', headers, body: '{}' });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { council: { enableWebGrounding: boolean; briefRevision: number; status: string; constraints: string[] }; steer: { briefRevision: number } };
    expect(body.council.enableWebGrounding).toBe(true);
    expect(body.council.briefRevision).toBe(2);
    expect(body.steer.briefRevision).toBe(2);
    expect(body.council.status).toBe('revising');
    // Must never promote model-authored draft text into authoritative owner steer constraints.
    expect(body.council.constraints.some((c) => c.includes('Confirm 2026 California EV rebate eligibility.'))).toBe(false);
    // Reject non-needs_evidence status with 409
    expect((await fetch(`${base}/api/councils/${ev.id}/verify-crux`, { method: 'POST', headers, body: '{}' })).status).toBe(409);

    const paused = (await hub.store.getCouncil(ev.id))!;
    paused.paused = true;
    await hub.store.saveCouncil(paused);
    expect((await fetch(`${base}/api/councils/${ev.id}/verify-crux`, { method: 'POST', headers, body: '{}' })).status).toBe(409);

    paused.paused = false;
    paused.status = 'accepted';
    await hub.store.saveCouncil(paused);
    expect((await fetch(`${base}/api/councils/${ev.id}/verify-crux`, { method: 'POST', headers, body: '{}' })).status).toBe(409);
  });
});
