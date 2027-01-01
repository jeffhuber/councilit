import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createCouncil, submitContribution } from '@councilit/shared';
import { HostedCloudSeatRunner } from '../src/cloud-seats.js';
import { callGeminiProvider } from '../src/providers/gemini.js';
import { MemoryCouncilStore } from '../src/store.js';

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const MIN_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<< /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n',
  'ascii',
);

describe('CI-CB08B6 hosted fixes: Gemini thinking budget, text-only JSON repair, Chair budget retirement, and provider media packaging', () => {
  it('adds thinkingBudget to Gemini maxOutputTokens so thorough reasoning never truncates JSON output', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"summary":"Ok","body":"Details"}' }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 200, thoughtsTokenCount: 500 },
        }),
        { status: 200 },
      );
    };
    const base = {
      apiKey: 'gm-test', modelId: 'gemini-2.5-pro', systemPrompt: 'sys', userPrompt: 'usr',
      images: [], documents: [], maxOutputTokens: 8192, fallbackInputTokens: 100,
      useWebSearch: true, signal: AbortSignal.timeout(5_000), fetchImpl,
      stripWebGroundingNote: (p: string) => p, estimateFallbackCostUsd: () => 0.1,
      responseSchema: { type: 'OBJECT', properties: { summary: { type: 'STRING' } } },
    };

    await callGeminiProvider({ ...base, thorough: true });
    const thoroughCfg = bodies[0].generationConfig as { maxOutputTokens: number; thinkingConfig: { thinkingBudget: number } };
    expect(thoroughCfg.thinkingConfig.thinkingBudget).toBe(4096);
    expect(thoroughCfg.maxOutputTokens).toBe(8192 + 4096);

    await callGeminiProvider({ ...base, thorough: false, useWebSearch: false });
    const quickProCfg = bodies[1].generationConfig as { maxOutputTokens: number; thinkingConfig: { thinkingBudget: number }; responseMimeType?: string };
    expect(quickProCfg.thinkingConfig.thinkingBudget).toBe(128);
    expect(quickProCfg.maxOutputTokens).toBe(8192 + 128);
    expect(quickProCfg.responseMimeType).toBe('application/json');

    await callGeminiProvider({ ...base, modelId: 'gemini-2.5-flash', thorough: false, useWebSearch: false });
    const quickFlashCfg = bodies[2].generationConfig as { maxOutputTokens: number; thinkingConfig: { thinkingBudget: number } };
    expect(quickFlashCfg.thinkingConfig.thinkingBudget).toBe(0);
    expect(quickFlashCfg.maxOutputTokens).toBe(8192);
  });

  it('repairs malformed Gemini JSON via a cheap text-only schema-enforced call without resending media or web search', async () => {
    const store = new MemoryCouncilStore();
    const geminiBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (String(input).includes('generativelanguage.googleapis.com')) {
        geminiBodies.push(body);
        const text = geminiBodies.length === 1
          ? `## Recommendation\nUse Viking K-2 with rain hood; total $4,200. ${'Detailed engineering comparison of gate reliability, battery backup, rain sealing, and serviceability across all bids. '.repeat(2)}`
          : JSON.stringify({ summary: 'Viking K-2 recommended', body: 'Use Viking K-2 with rain hood; total $4,200.' });
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 100, thoughtsTokenCount: 0 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"summary":"OpenAI pick","body":"LiftMaster details."}' } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }), { status: 200 });
    };

    const council = createCouncil({
      title: 'Gemini JSON Repair', problem: 'Compare gate operators.', deliberationDepth: 'thorough',
      allowPaidCloudSeats: true, enableWebGrounding: true, budgetCapUsd: 10, quorumCount: 2, chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'openai', vendorVerified: true, modelId: 'gpt-4.1', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'gemini-cloud', displayName: 'Gemini', vendor: 'google', vendorVerified: true, modelId: 'gemini-2.5-pro', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', vendorVerified: true, modelId: 'gpt-4.1', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
    council.attachments = [{ id: 'att_img1', filename: 'gate.png', mimeType: 'image/png', sizeBytes: fakePng.length, tier: 'required', uploadedBy: 'owner', uploadedAt: new Date().toISOString() }];
    await store.createCouncilIfAbsent(council, 'test.create', 'owner', [
      { id: 'att_img1', councilId: council.id, workspaceId: council.workspaceId, filename: 'gate.png', mimeType: 'image/png', sizeBytes: fakePng.length, dataBytes: fakePng, createdAt: new Date().toISOString() },
    ]);

    await new HostedCloudSeatRunner(store, () => undefined, { geminiApiKey: 'gm-test', openaiApiKey: 'sk-test', fetchImpl }).dispatchForCouncil(council.id);

    expect(geminiBodies).toHaveLength(2);
    const call1Parts = ((geminiBodies[0].contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]).parts;
    expect(call1Parts.some((p) => 'inlineData' in p)).toBe(true);
    expect(geminiBodies[0].tools).toBeDefined();

    const call2Parts = ((geminiBodies[1].contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]).parts;
    expect(call2Parts.some((p) => 'inlineData' in p)).toBe(false);
    expect(geminiBodies[1].tools).toBeUndefined();
    const call2Cfg = geminiBodies[1].generationConfig as { responseMimeType?: string; thinkingConfig?: { thinkingBudget: number }; maxOutputTokens: number };
    expect(call2Cfg.responseMimeType).toBe('application/json');
    expect(call2Cfg.thinkingConfig?.thinkingBudget).toBe(128);
    expect(call2Cfg.maxOutputTokens).toBe(8192 + 128);
    expect((await store.getCouncil(council.id))!.contributions.some((c) => c.seatId === 'gemini-cloud' && c.kind === 'proposal')).toBe(true);
  });

  it('immediately retires a permanently budget-blocked Hub Chair assignment instead of hanging until lease expiry', async () => {
    const store = new MemoryCouncilStore();
    const council = createCouncil({
      title: 'Chair Budget Block', problem: 'A'.repeat(20_000), deliberationDepth: 'thorough',
      allowPaidCloudSeats: true, budgetCapUsd: 0.5, quorumCount: 2, chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', vendorVerified: true, modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 600 },
        { seatId: 'p1', displayName: 'P1', vendor: 'openai', vendorVerified: true, modelId: 'gpt-4.1', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'p2', displayName: 'P2', vendor: 'google', vendorVerified: true, modelId: 'gemini-2.5-pro', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    for (const sid of ['p1', 'p2']) {
      const a = council.assignments.find((x) => x.seatId === sid && x.phase === 'round1_blind')!;
      submitContribution(council, { seatId: sid, assignmentId: a.id, expectedBriefRevision: 1, kind: 'proposal', summary: sid, body: 'Proposal text.', vendorVerified: true });
    }
    await store.saveCouncil(council, 'test.setup', 'owner');

    const ran = await new HostedCloudSeatRunner(store, () => undefined, {
      anthropicApiKey: 'sk-ant-test',
      fetchImpl: async () => { throw new Error('should not call provider when budget blocked'); },
    }).runHubChairIfReady(council.id);
    expect(ran).toBe(false);

    const after = (await store.getCouncil(council.id))!;
    expect(after.status).toBe('degraded');
    expect(after.assignments.find((a) => a.seatId === 'hub-chair' && a.phase === 'synthesizing')?.status).toBe('timed_out');
    expect(after.handoffTrace.some((t) => t.seatId === 'hub-chair' && /budget cap exceeded/i.test(t.detail))).toBe(true);
  });

  it('records non-truncated PDF extracted text under deliveredAsExtractedText for xAI with a transparent degraded_fallback limitation', async () => {
    const store = new MemoryCouncilStore();
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '{"summary":"Grok pick","body":"Reviewed RNA-296-Viking.pdf."}' } }], usage: { prompt_tokens: 200, completion_tokens: 80 } }), { status: 200 });

    const council = createCouncil({
      title: 'Grok PDF Text Coverage', problem: 'Compare bids.', allowPaidCloudSeats: true, budgetCapUsd: 10, quorumCount: 1, chairSeatId: 'manual-chair',
      seats: [
        { seatId: 'manual-chair', displayName: 'Chair', vendor: 'custom', vendorVerified: false, modelId: 'vendor-managed', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'grok-cloud', displayName: 'Grok', vendor: 'xai', vendorVerified: true, modelId: 'grok-4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    council.evidenceRevision = 1;
    council.attachments = [{ id: 'att_bid1', filename: 'RNA-296-Viking.pdf', mimeType: 'application/pdf', sizeBytes: MIN_PDF.length, tier: 'required', piiScreened: true, evidenceStatus: 'ready', uploadedBy: 'owner', uploadedAt: new Date().toISOString() }];
    await store.createCouncilIfAbsent(council, 'test.setup', 'owner', [
      { id: 'att_bid1', councilId: council.id, workspaceId: council.workspaceId, filename: 'RNA-296-Viking.pdf', mimeType: 'application/pdf', sizeBytes: MIN_PDF.length, dataBytes: MIN_PDF, extractedText: 'Viking K-2 operator bid: $7,640 total.', createdAt: new Date().toISOString() },
    ]);

    await new HostedCloudSeatRunner(store, () => undefined, { xaiApiKey: 'xai-test', fetchImpl }).dispatchForCouncil(council.id);

    const after = (await store.getCouncil(council.id))!;
    expect(after.seatEvidenceDelivery?.['grok-cloud']?.deliveredAsExtractedText).toEqual(['att_bid1']);
    expect(after.seatEvidenceDelivery?.['grok-cloud']?.omitted).toEqual([]);
    expect(after.seatLimitations?.['grok-cloud']?.some((l) => l.code === 'UNSUPPORTED_MEDIA' && l.disposition === 'degraded_fallback' && l.attachmentIds.includes('att_bid1'))).toBe(true);
  });

  it('compacts oversized photos on-the-fly when a byte-constrained Gemini seat exceeds 14 MB so required photos are not dropped', async () => {
    if (!HAS_FFMPEG) return;
    const rawRgb = randomBytes(1500 * 1000 * 3);
    const gen = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '1500x1000', '-i', 'pipe:0', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'], { input: rawRgb, maxBuffer: 20 * 1024 * 1024 });
    expect(gen.status).toBe(0);
    const bigPng = gen.stdout;
    expect(bigPng.length).toBeGreaterThan(4_000_000);

    const store = new MemoryCouncilStore();
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"summary":"Gemini ok","body":"Saw all 4 photos."}' }] } }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 100 } }), { status: 200 });

    const council = createCouncil({
      title: 'Gemini Byte Budget Compaction', problem: 'Inspect all 4 required site photos.', allowPaidCloudSeats: true, budgetCapUsd: 10, quorumCount: 1, chairSeatId: 'manual-chair',
      seats: [
        { seatId: 'manual-chair', displayName: 'Chair', vendor: 'custom', vendorVerified: false, modelId: 'vendor-managed', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'gemini-cloud', displayName: 'Gemini', vendor: 'google', vendorVerified: true, modelId: 'gemini-2.5-pro', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    council.evidenceRevision = 1;
    council.attachments = [];
    const files = [];
    for (let i = 1; i <= 4; i += 1) {
      const id = `att_photo_${i}`;
      council.attachments.push({ id, filename: `photo_${i}.png`, mimeType: 'image/png', sizeBytes: bigPng.length, tier: 'required', uploadedBy: 'owner', uploadedAt: new Date().toISOString() });
      files.push({ id, councilId: council.id, workspaceId: council.workspaceId, filename: `photo_${i}.png`, mimeType: 'image/png', sizeBytes: bigPng.length, dataBytes: bigPng, createdAt: new Date().toISOString() });
    }
    await store.createCouncilIfAbsent(council, 'test.setup', 'owner', files);

    await new HostedCloudSeatRunner(store, () => undefined, { geminiApiKey: 'gm-test', fetchImpl }).dispatchForCouncil(council.id);

    const del = (await store.getCouncil(council.id))!.seatEvidenceDelivery?.['gemini-cloud'];
    expect(del?.deliveredDirectly).toHaveLength(4);
    expect(del?.omitted).toEqual([]);
  });
});
