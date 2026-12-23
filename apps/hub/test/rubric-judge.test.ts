import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil, proposeDraft, submitContribution } from '@councilit/shared';
import { createHubApp } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';
import { planCrossVendorJudgeBatches } from '../src/rubric-judge.js';

describe('Milestone 7 PR-1b: Async Cross-Vendor Rubric Judge', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('partitions seats into minimal cross-vendor judge batches with zero self-judging', () => {
    const seats = [
      { seatId: 'claude-cloud', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api' as const },
      { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1-mini', wakeMode: 'byok_api' as const },
      { seatId: 'gemini-cloud', displayName: 'Gemini', vendor: 'google', modelId: 'gemini-2.5-flash', wakeMode: 'byok_api' as const },
    ];
    const batches = planCrossVendorJudgeBatches(seats, { anthropic: true, openai: true, google: true });
    expect(batches).toHaveLength(2);
    for (const b of batches) for (const s of b.targetSeats) expect(s.vendor).not.toBe(b.judgeVendor);
    expect(batches.flatMap((b) => b.targetSeats.map((s) => s.seatId)).sort()).toEqual(['claude-cloud', 'gemini-cloud', 'openai-cloud']);

    const single = planCrossVendorJudgeBatches(seats, { anthropic: true, openai: false, google: false });
    expect(single).toHaveLength(1);
    expect(single[0].targetSeats.map((s) => s.seatId).sort()).toEqual(['gemini-cloud', 'openai-cloud']);
  });

  it('runs async post-accept rubric judge for paid councils and blocks silent spillover on unpaid councils', async () => {
    const store = new MemoryCouncilStore();
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const rawBody = String(init?.body ?? '');
      calls.push(url);
      if (url.includes('anthropic.com')) {
        const evals = rawBody.includes('ollama-qwen')
          ? [
              { seatId: 'ollama-qwen', accuracy: 8, alpha: 8.5, critique: 7, discipline: 9, notes: 'Good local synthesis.' },
              { seatId: 'ollama-llama', accuracy: 7.5, alpha: 7, critique: 7, discipline: 8, notes: 'Clean alternative.' },
            ]
          : [
              { seatId: 'openai-cloud', accuracy: 8.5, alpha: 9, critique: 7.5, discipline: 9, notes: 'Clear synthesis.' },
              { seatId: 'gemini-cloud', accuracy: 7.5, alpha: 7, critique: 7, discipline: 8.5, notes: 'Solid baseline.' },
            ];
        return new Response(JSON.stringify({
          content: [{ type: 'tool_use', name: 'emit_rubric_evaluations', input: { evaluations: evals } }],
          usage: { input_tokens: 400, output_tokens: 120 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ evaluations: [
          { seatId: 'claude-cloud', accuracy: 9, alpha: 8, critique: 8, discipline: 9, notes: 'Strong chair.' },
        ] }) } }],
        usage: { prompt_tokens: 380, completion_tokens: 90 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const hub = createHubApp({
      store,
      ownerAdminKey: 'test-owner-key',
      cloudProviders: { anthropicApiKey: 'sk-ant-test', openaiApiKey: 'sk-openai-test', geminiApiKey: 'gem-test', fetchImpl: mockFetch },
    });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', resolve));
    const port = (hub.server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(() => hub.close());

    const paid = createCouncil({
      id: 'CI-M7-PAID', workspaceId: 'personal', title: 'Paid Rubric Council', problem: 'Choose architecture.', category: 'strategy',
      allowPaidCloudSeats: true, chairSeatId: 'claude-cloud',
      seats: [
        { seatId: 'claude-cloud', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', vendorVerified: true },
        { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1-mini', wakeMode: 'byok_api', vendorVerified: true },
        { seatId: 'gemini-cloud', displayName: 'Gemini', vendor: 'google', modelId: 'gemini-2.5-flash', wakeMode: 'byok_api', vendorVerified: true },
      ],
    });
    submitContribution(paid, { seatId: 'claude-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'A', body: 'A body' });
    submitContribution(paid, { seatId: 'openai-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'B', body: 'B body' });
    submitContribution(paid, { seatId: 'gemini-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'C', body: 'C body' });
    const paidDraft = proposeDraft(paid, { chairSeatId: 'claude-cloud', expectedBriefRevision: 1, markdown: '# Draft\nChoose A.', whatCouldChange: 'Cost', versionNote: 'v1', dispositions: [] });
    await store.saveCouncil(paid);

    const acceptRes = await fetch(`${baseUrl}/api/councils/${paid.id}/accept`, {
      method: 'POST', headers: { Authorization: 'Bearer test-owner-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftHash: paidDraft.draftHash }),
    });
    expect(acceptRes.status).toBe(200);

    let finalCouncil = await store.getCouncil(paid.id);
    for (let i = 0; i < 30; i += 1) {
      finalCouncil = await store.getCouncil(paid.id);
      if ((finalCouncil?.evaluations.filter((e) => e.evaluatorType === 'cross_vendor_rubric').length ?? 0) === 3) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const rubrics = finalCouncil?.evaluations.filter((e) => e.evaluatorType === 'cross_vendor_rubric') ?? [];
    expect(rubrics).toHaveLength(3);
    expect(calls).toHaveLength(2);
    for (const r of rubrics) expect(r.evaluatorId).not.toBe(`judge:${r.vendor}`);

    const analyticsRes = await fetch(`${baseUrl}/api/analytics?workspaceId=personal`, { headers: { Authorization: 'Bearer test-owner-key' } });
    const analyticsJson = (await analyticsRes.json()) as { leaderboard: Array<{ seatId: string; avgRubricOverall: number; avgRubricAlpha: number; rubricCount: number }> };
    const openaiRow = analyticsJson.leaderboard.find((r) => r.seatId === 'openai-cloud');
    expect(openaiRow?.avgRubricOverall).toBe(8.5);
    expect(openaiRow?.avgRubricAlpha).toBe(9);
    expect(openaiRow?.rubricCount).toBe(1);

    const unpaid = createCouncil({
      id: 'CI-M7-FREE', workspaceId: 'personal', title: 'Free Local Council', problem: 'Local decision.', category: 'strategy',
      allowPaidCloudSeats: false, chairSeatId: 'ollama-qwen',
      seats: [
        { seatId: 'ollama-qwen', displayName: 'Qwen', vendor: 'ollama', modelId: 'qwen2.5:14b', wakeMode: 'push_runner', vendorVerified: true },
        { seatId: 'ollama-llama', displayName: 'Llama', vendor: 'ollama', modelId: 'llama3.3:70b', wakeMode: 'push_runner', vendorVerified: true },
      ],
    });
    submitContribution(unpaid, { seatId: 'ollama-qwen', expectedBriefRevision: 1, kind: 'proposal', summary: 'Q', body: 'Q body' });
    submitContribution(unpaid, { seatId: 'ollama-llama', expectedBriefRevision: 1, kind: 'proposal', summary: 'L', body: 'L body' });
    const freeDraft = proposeDraft(unpaid, { chairSeatId: 'ollama-qwen', expectedBriefRevision: 1, markdown: '# Local\nChoose Q.', whatCouldChange: 'Benchmarks', versionNote: 'v1', dispositions: [] });
    await store.saveCouncil(unpaid);

    const freeAccept = await fetch(`${baseUrl}/api/councils/${unpaid.id}/accept`, {
      method: 'POST', headers: { Authorization: 'Bearer test-owner-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftHash: freeDraft.draftHash }),
    });
    expect(freeAccept.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toHaveLength(2);

    const blockedManual = await fetch(`${baseUrl}/api/councils/${unpaid.id}/rubric-judge`, {
      method: 'POST', headers: { Authorization: 'Bearer test-owner-key', 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(blockedManual.status).toBe(400);

    // Explicit opt-in on unpaid council respects its existing budgetCapUsd (default $5)
    const optedInManual = await fetch(`${baseUrl}/api/councils/${unpaid.id}/rubric-judge`, {
      method: 'POST', headers: { Authorization: 'Bearer test-owner-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowPaidCloudSeats: true }),
    });
    expect(optedInManual.status).toBe(200);
    const optedBody = (await optedInManual.json()) as { result: { evaluatedSeats: number } };
    expect(optedBody.result.evaluatedSeats).toBe(2);
    expect(calls.length).toBe(3);

    // Explicit $0 budgetCapUsd is NEVER bypassed even with allowPaidCloudSeats=true override
    const zeroCap = createCouncil({
      id: 'CI-M7-ZERO', workspaceId: 'personal', title: 'Zero Cap', problem: 'Zero budget.', category: 'strategy',
      allowPaidCloudSeats: false, budgetCapUsd: 0, chairSeatId: 'ollama-qwen',
      seats: unpaid.seats,
    });
    submitContribution(zeroCap, { seatId: 'ollama-qwen', expectedBriefRevision: 1, kind: 'proposal', summary: 'Q', body: 'Q' });
    submitContribution(zeroCap, { seatId: 'ollama-llama', expectedBriefRevision: 1, kind: 'proposal', summary: 'L', body: 'L' });
    const zDraft = proposeDraft(zeroCap, { chairSeatId: 'ollama-qwen', expectedBriefRevision: 1, markdown: '# Z', whatCouldChange: 'None', versionNote: 'v1', dispositions: [] });
    await store.saveCouncil(zeroCap);
    await fetch(`${baseUrl}/api/councils/${zeroCap.id}/accept`, { method: 'POST', headers: { Authorization: 'Bearer test-owner-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ draftHash: zDraft.draftHash }) });
    const zeroRes = await fetch(`${baseUrl}/api/councils/${zeroCap.id}/rubric-judge`, { method: 'POST', headers: { Authorization: 'Bearer test-owner-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ allowPaidCloudSeats: true }) });
    expect(zeroRes.status).toBe(200);
    expect(((await zeroRes.json()) as { result: { evaluatedSeats: number } }).result.evaluatedSeats).toBe(0);
    expect(calls.length).toBe(3);
  });
});
