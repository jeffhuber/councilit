import { describe, expect, it } from 'vitest';
import { createCouncil } from '@councilit/shared';
import { estimateMaxCallCostUsd, HostedCloudSeatRunner } from '../src/cloud-seats.js';
import { fitVisionImageMaxDim } from '../src/image-normalize.js';
import { callAnthropicProvider } from '../src/providers/anthropic.js';
import { MemoryCouncilStore } from '../src/store.js';

function makeSolidPng(width: number, height: number): Buffer {
  // Minimal valid PNG with exact IHDR dimensions (header + IHDR + empty IDAT + IEND)
  // For real ffmpeg resize testing, generate a real oversized JPEG via ffmpeg if available;
  // here we also test the fast PNG IHDR dimension skip path directly.
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = 2;
  return Buffer.concat([sig, ihdr]);
}

describe('CI-CB08B6 Hosted Cloud Fixes: Cost Reservations, Anthropic Many-Image Fit & Immediate Skip Retirement', () => {
  it('keeps concurrent 4-vendor 26-file thorough reservations comfortably under $10 budget cap', () => {
    const sys = 'You are an independent Blind Round 1 analyst on Council It.';
    const usr = 'x'.repeat(28_000);
    const docs = [
      { id: 'd1', filename: 'arch.pdf', mimeType: 'application/pdf' as const, base64: '', sizeBytes: 600_000, pageCount: 6, extractedChars: 12_000 },
      { id: 'd2', filename: 'guide1.pdf', mimeType: 'application/pdf' as const, base64: '', sizeBytes: 1_700_000, pageCount: 10, extractedChars: 20_000 },
      { id: 'd3', filename: 'guide2.pdf', mimeType: 'application/pdf' as const, base64: '', sizeBytes: 2_400_000, pageCount: 12, extractedChars: 24_000 },
      { id: 'd4', filename: 'bid1.pdf', mimeType: 'application/pdf' as const, base64: '', sizeBytes: 1_000_000, pageCount: 3, extractedChars: 5_000 },
      { id: 'd5', filename: 'bid2.pdf', mimeType: 'application/pdf' as const, base64: '', sizeBytes: 1_100_000, pageCount: 3, extractedChars: 5_000 },
      { id: 'd6', filename: 'bid3.pdf', mimeType: 'application/pdf' as const, base64: '', sizeBytes: 1_000_000, pageCount: 3, extractedChars: 5_000 },
    ];
    const claudeEst = estimateMaxCallCostUsd('anthropic', 'claude-opus-4-6', sys, usr, 8192, 19, true, true, docs);
    const openaiEst = estimateMaxCallCostUsd('openai', 'gpt-4.1', sys, usr, 8192, 19, true, true, docs);
    const geminiEst = estimateMaxCallCostUsd('google', 'gemini-2.5-pro', sys, usr, 8192, 19, true, true, docs);
    const grokEst = estimateMaxCallCostUsd('xai', 'grok-4', sys, usr, 8192, 19, true, true, []);
    const totalConcurrent = claudeEst + openaiEst + geminiEst + grokEst;

    expect(claudeEst).toBeGreaterThan(1.5);
    expect(claudeEst).toBeLessThan(3.5);
    expect(openaiEst).toBeLessThan(1.5);
    expect(geminiEst).toBeLessThan(2.0);
    expect(grokEst).toBeLessThan(2.0);
    expect(totalConcurrent).toBeLessThan(8.0);

    // Unknown custom models still fail closed at high ceiling rates
    const unknownEst = estimateMaxCallCostUsd('anthropic', 'claude-future-unknown-9', sys, usr, 8192, 19, true, true, docs);
    expect(unknownEst).toBeGreaterThan(claudeEst * 2);

    // Multilingual UTF-8 input scales by byte length, not UTF-16 code units
    const asciiEst = estimateMaxCallCostUsd('anthropic', 'claude-sonnet-4-6', '', 'a'.repeat(10_000), 1000, 0, false, false);
    const cjkEst = estimateMaxCallCostUsd('anthropic', 'claude-sonnet-4-6', '', '漢'.repeat(10_000), 1000, 0, false, false);
    expect(cjkEst).toBeGreaterThan(asciiEst);
  });

  it('skips ffmpeg resize when image dimensions are already <= 1960px', async () => {
    const smallPng = makeSolidPng(1200, 900);
    const res = await fitVisionImageMaxDim(smallPng, 'image/png', 1960);
    expect(res.resized).toBe(false);
    expect(res.buffer).toBe(smallPng);
  });

  it('does not waste a second Anthropic call dropping web search on image-dimension HTTP 400 errors', async () => {
    let calls = 0;
    const fetchMock = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'messages.0.content.9.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    await expect(
      callAnthropicProvider({
        apiKey: 'test-key',
        modelId: 'claude-opus-4-6',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxOutputTokens: 1024,
        fallbackInputTokens: 100,
        images: [],
        useWebSearch: true,
        thorough: true,
        signal: new AbortController().signal,
        fetchImpl: fetchMock,
        stripWebGroundingNote: (p) => p,
        estimateFallbackCostUsd: () => 0.1,
        tool: { name: 'emit_proposal', description: 'emit', input_schema: { type: 'object', properties: {}, required: [] } },
      }),
    ).rejects.toThrow(/image dimensions exceed max allowed size/);
    expect(calls).toBe(1);
  });

  it('retires budget-skipped hosted proposer assignments immediately instead of leaving them active until lease expiry', async () => {
    const store = new MemoryCouncilStore();
    const council = createCouncil({
      id: 'CI-BUDGET-SKIP',
      workspaceId: 'personal',
      title: 'Tight Budget Test',
      problem: 'Compare options.',
      category: 'general',
      dataClass: 'personal_nonsensitive',
      mode: 'live',
      deliberationDepth: 'thorough',
      quorumCount: 2,
      budgetCapUsd: 0.01,
      allowPaidCloudSeats: true,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 600 },
        { seatId: 'claude-cloud', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-opus-4-6', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 600 },
      ],
    });
    await store.saveCouncil(council);
    const runner = new HostedCloudSeatRunner(
      store,
      () => {},
      { anthropicApiKey: 'test-a', openaiApiKey: 'test-o', fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch },
    );
    await runner.dispatchForCouncil('CI-BUDGET-SKIP');
    const updated = await store.getCouncil('CI-BUDGET-SKIP');
    expect(updated?.status).toBe('degraded');
    expect(updated?.assignments.filter((a) => a.phase === 'round1_blind').every((a) => a.status === 'timed_out')).toBe(true);
    expect(updated?.handoffTrace.some((t) => /budget cap exceeded/i.test(t.detail))).toBe(true);
  });
});
