import { describe, expect, it } from 'vitest';
import { createCouncil } from '@councilit/shared';
import { HostedCloudSeatRunner } from '../src/cloud-seats.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Hosted Cloud Seats & Built-in Hub Chair (Hard $2 Cap, Zero Silent Spillover)', () => {
  const buildHostedCouncil = (opts: { id?: string; budgetCapUsd?: number } = {}) =>
    createCouncil({
      id: opts.id ?? 'CI-CLOUD-OPTIN',
      workspaceId: 'angel',
      title: 'Family Weekend Trip',
      problem: 'Compare Monterey, Santa Barbara, and Napa for a 3-day weekend under $2,000.',
      budgetCapUsd: opts.budgetCapUsd ?? 2,
      allowPaidCloudSeats: true,
      constraints: ['Under $2,000 total', 'Driveable from Bay Area'],
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'hosted-chair', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
        { seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'hosted-claude', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
        { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'hosted-openai', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
        { seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', modelId: 'hosted-gemini', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      ],
    });

  it('refuses paid cloud execution when allowPaidCloudSeats=false (zero silent spillover)', async () => {
    const store = new MemoryCouncilStore();
    let fetchCalled = 0;
    const runner = new HostedCloudSeatRunner(store, () => {}, {
      anthropicApiKey: 'a',
      openaiApiKey: 'o',
      geminiApiKey: 'g',
      fetchImpl: async () => {
        fetchCalled += 1;
        return new Response('{}', { status: 200 });
      },
    });
    const council = buildHostedCouncil({ id: 'CI-CLOUD-BLOCKED' });
    council.allowPaidCloudSeats = false;
    await store.saveCouncil(council);
    const res = await runner.dispatchForCouncil(council.id);
    expect(res.skipped).toBe('paid_seats_not_opted_in');
    expect(fetchCalled).toBe(0);
  });

  it('runs 3-vendor Blind Round 1 in parallel, auto-unseals, synthesizes Draft v1 via Hub Chair, and enforces aggregate budget cap', async () => {
    const store = new MemoryCouncilStore();
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('api.anthropic.com')) {
        const isChair = String(init?.body ?? '').includes('Built-in Hub Chair');
        const payload = isChair
          ? JSON.stringify({
              markdown: '# Recommendation\n**Monterey** wins under $2,000.',
              whatCouldChange: 'Hotel availability',
              versionNote: 'v1 synthesis across 3 cloud vendors',
              gateOutcomeHint: 'ready_to_accept',
              dispositions: [],
            })
          : JSON.stringify({ summary: 'Claude picks Monterey', body: 'Monterey fits budget cleanly.' });
        return new Response(JSON.stringify({ content: [{ text: payload }], usage: { input_tokens: 1200, output_tokens: 400 } }), { status: 200 });
      }
      if (url.includes('api.openai.com')) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ summary: 'OpenAI picks Santa Barbara', body: 'Santa Barbara great weather.' }) } }],
            usage: { prompt_tokens: 1100, completion_tokens: 350 },
          }),
          { status: 200 },
        );
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: 'Gemini picks Monterey', body: 'Monterey shortest drive.' }) }] } }],
            usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 300 },
          }),
          { status: 200 },
        );
      }
      return new Response('bad url', { status: 404 });
    };

    const runner = new HostedCloudSeatRunner(store, () => {}, {
      anthropicApiKey: 'test-a',
      openaiApiKey: 'test-o',
      geminiApiKey: 'test-g',
      fetchImpl: mockFetch,
    });

    const council = buildHostedCouncil({ id: 'CI-CLOUD-FULL', budgetCapUsd: 2 });
    await store.saveCouncil(council);
    const out = await runner.dispatchForCouncil(council.id);
    expect(out.ranProposers).toBe(3);
    expect(out.ranChair).toBe(true);

    const updated = (await store.getCouncil(council.id))!;
    expect(updated.status).toBe('ready_to_accept');
    expect(updated.drafts).toHaveLength(1);
    expect(updated.drafts[0].markdown).toContain('Monterey');
    expect(updated.spentUsd).toBeGreaterThan(0);
    expect(updated.spentUsd).toBeLessThan(2);

    // Aggregate conservative pre-call reservation: $0.16 cap admits at most 1 concurrent proposer;
    // when that proposer's actual spend consumes the cap (~$0.15), Wave 2 blocks OpenAI+Gemini before fetch
    let cappedCalls = 0;
    let cappedInFlight = 0;
    let cappedMaxInFlight = 0;
    const cappedRunner = new HostedCloudSeatRunner(store, () => {}, {
      anthropicApiKey: 'test-a',
      openaiApiKey: 'test-o',
      geminiApiKey: 'test-g',
      fetchImpl: async (input, init) => {
        cappedCalls += 1;
        cappedInFlight += 1;
        cappedMaxInFlight = Math.max(cappedMaxInFlight, cappedInFlight);
        try {
          await new Promise((r) => setTimeout(r, 15));
          const url = String(input);
          if (url.includes('api.anthropic.com')) {
            return new Response(
              JSON.stringify({ content: [{ text: JSON.stringify({ summary: 'Tight A', body: 'Near cap.' }) }], usage: { input_tokens: 500, output_tokens: 9500 } }),
              { status: 200 },
            );
          }
          return mockFetch(input, init);
        } finally {
          cappedInFlight -= 1;
        }
      },
    });
    const tightCap = buildHostedCouncil({ id: 'CI-CLOUD-TIGHT', budgetCapUsd: 0.16 });
    await store.saveCouncil(tightCap);
    const tightOut = await cappedRunner.dispatchForCouncil(tightCap.id);
    expect(cappedMaxInFlight).toBe(1);
    expect(cappedCalls).toBe(1);
    expect(tightOut.ranProposers).toBe(1);
    expect(tightOut.ranChair).toBe(false);

    // $0.01 cap blocks all paid calls before any fetch
    const capped = buildHostedCouncil({ id: 'CI-CLOUD-CAPPED', budgetCapUsd: 0.01 });
    await store.saveCouncil(capped);
    const capOut = await runner.dispatchForCouncil(capped.id);
    expect(capOut.ranProposers).toBe(0);
    expect(capOut.ranChair).toBe(false);

    // Non-hosted chair (e.g. Devin webhook) gets woken via onAutoUnsealed when hosted proposers hit quorum
    let wokenChairCouncilId: string | null = null;
    const nonHostedChairCouncil = createCouncil({
      id: 'CI-CLOUD-EXT-CHAIR',
      workspaceId: 'angel',
      title: 'Hybrid Chair Wake',
      problem: 'Ensure external chair wakes when hosted proposers auto-unseal.',
      budgetCapUsd: 2,
      allowPaidCloudSeats: true,
      chairSeatId: 'devin-chair',
      seats: [
        { seatId: 'devin-chair', displayName: 'Devin Chair', vendor: 'cognition', modelId: 'devin-bot', wakeMode: 'push_devin_api', role: 'chair', leaseSeconds: 600 },
        { seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'hosted-claude', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
        { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'hosted-openai', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      ],
    });
    await store.saveCouncil(nonHostedChairCouncil);
    const hybridRunner = new HostedCloudSeatRunner(
      store,
      () => {},
      { anthropicApiKey: 'test-a', openaiApiKey: 'test-o', fetchImpl: mockFetch },
      undefined,
      async (unsealed) => {
        wokenChairCouncilId = unsealed.id;
      },
    );
    await hybridRunner.dispatchForCouncil(nonHostedChairCouncil.id);
    expect(wokenChairCouncilId).toBe('CI-CLOUD-EXT-CHAIR');
  });

  it('fails closed on missing chair provider key, malformed chair JSON, and omitted P0 dispositions while preserving incurred API cost', async () => {
    const store = new MemoryCouncilStore();

    // 1. Missing Anthropic key must NOT silently reroute an anthropic chair to OpenAI
    let rerouteCalls = 0;
    const noAnthRunner = new HostedCloudSeatRunner(store, () => {}, {
      openaiApiKey: 'only-openai',
      fetchImpl: async () => {
        rerouteCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });
    const noAnthCouncil = buildHostedCouncil({ id: 'CI-CLOUD-NO-REROUTE', budgetCapUsd: 2 });
    noAnthCouncil.status = 'synthesizing';
    await store.saveCouncil(noAnthCouncil);
    expect(await noAnthRunner.runHubChairIfReady(noAnthCouncil.id)).toBe(false);
    expect(rerouteCalls).toBe(0);

    // 2. Malformed chair output is NOT published as a draft, yet incurred API cost IS recorded
    const malformedRunner = new HostedCloudSeatRunner(store, () => {}, {
      anthropicApiKey: 'test-a',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ content: [{ text: 'Sorry I cannot produce JSON right now' }], usage: { input_tokens: 1000, output_tokens: 200 } }),
          { status: 200 },
        ),
    });
    const malformedCouncil = buildHostedCouncil({ id: 'CI-CLOUD-MALFORMED', budgetCapUsd: 2 });
    malformedCouncil.status = 'synthesizing';
    await store.saveCouncil(malformedCouncil);
    expect(await malformedRunner.runHubChairIfReady(malformedCouncil.id)).toBe(false);
    const afterMalformed = (await store.getCouncil(malformedCouncil.id))!;
    expect(afterMalformed.drafts).toHaveLength(0);
    expect(afterMalformed.spentUsd).toBeGreaterThan(0);

    // 3. Omitting a disposition for an open P0 finding fails closed (no fabricated acceptance) AND still persists API cost
    const omitDispRunner = new HostedCloudSeatRunner(store, () => {}, {
      anthropicApiKey: 'test-a',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            content: [{ text: JSON.stringify({ markdown: '# Draft ignoring P0', whatCouldChange: 'n/a', versionNote: 'v2', dispositions: [] }) }],
            usage: { input_tokens: 1500, output_tokens: 300 },
          }),
          { status: 200 },
        ),
    });
    const p0Council = buildHostedCouncil({ id: 'CI-CLOUD-P0-FAILCLOSED', budgetCapUsd: 2 });
    p0Council.status = 'revising';
    p0Council.drafts.push({
      version: 1,
      draftHash: 'sha256:v1seedhash',
      briefRevision: 1,
      chairSeatId: 'hub-chair',
      markdown: '# Draft v1',
      whatCouldChange: 'Findings',
      versionNote: 'v1',
      dispositions: [],
      createdAt: new Date().toISOString(),
    });
    p0Council.assignments.push({
      id: 'asgn_chair_rev_p0',
      councilId: p0Council.id,
      seatId: 'hub-chair',
      round: 2,
      briefRevision: 1,
      phase: 'revising',
      draftHash: 'sha256:v1seedhash',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      status: 'active',
    });
    p0Council.findings.push({
      id: 'fnd_p0_open',
      councilId: p0Council.id,
      contributionId: 'ctr_1',
      seatId: 'cloud-openai',
      briefRevision: 1,
      severity: 'P0',
      summary: 'Critical safety blocker',
      evidence: 'Observed failure',
      proposedFix: 'Must address explicitly',
      status: 'open',
      createdAt: new Date().toISOString(),
    });
    await store.saveCouncil(p0Council);
    expect(await omitDispRunner.runHubChairIfReady(p0Council.id)).toBe(false);
    const afterP0 = (await store.getCouncil(p0Council.id))!;
    expect(afterP0.drafts).toHaveLength(1);
    expect(afterP0.findings[0].status).toBe('open');
    expect(afterP0.handoffTrace.some((t) => /disposition|fnd_p0_open/i.test(t.detail))).toBe(true);
    expect(afterP0.spentUsd).toBeGreaterThan(0);

    // 4. Two concurrent runner instances sharing a store must NOT duplicate paid calls (CAS claim prevents double-spend)
    let replicaCalls = 0;
    const replicaFetch: typeof fetch = async () => {
      replicaCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return new Response(
        JSON.stringify({ content: [{ text: JSON.stringify({ summary: 'One-shot', body: 'Deduped across replicas.' }) }], usage: { input_tokens: 500, output_tokens: 100 } }),
        { status: 200 },
      );
    };
    const replicaCouncil = createCouncil({
      id: 'CI-CLOUD-REPLICAS',
      workspaceId: 'angel',
      title: 'Replica Dedupe',
      problem: 'Two hub instances must not double-bill.',
      budgetCapUsd: 2,
      allowPaidCloudSeats: true,
      chairSeatId: 'devin-chair',
      seats: [
        { seatId: 'devin-chair', displayName: 'Devin', vendor: 'cognition', modelId: 'devin-bot', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
        { seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'hosted-claude', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      ],
    });
    await store.saveCouncil(replicaCouncil);
    const r1 = new HostedCloudSeatRunner(store, () => {}, { anthropicApiKey: 'a', fetchImpl: replicaFetch });
    const r2 = new HostedCloudSeatRunner(store, () => {}, { anthropicApiKey: 'a', fetchImpl: replicaFetch });
    await Promise.all([r1.dispatchForCouncil(replicaCouncil.id), r2.dispatchForCouncil(replicaCouncil.id)]);
    expect(replicaCalls).toBe(1);

    // 5. Cross-replica persisted budget reservation: two replicas with tight $0.16 cap cannot both dispatch concurrently or exceed actual spend cap
    let budgetReplicaCalls = 0;
    let replicaInFlight = 0;
    let replicaMaxInFlight = 0;
    const budgetReplicaFetch: typeof fetch = async () => {
      budgetReplicaCalls += 1;
      replicaInFlight += 1;
      replicaMaxInFlight = Math.max(replicaMaxInFlight, replicaInFlight);
      try {
        await new Promise((r) => setTimeout(r, 25));
        return new Response(
          JSON.stringify({ content: [{ text: JSON.stringify({ summary: 'Tight', body: 'Under cap.' }) }], usage: { input_tokens: 500, output_tokens: 9500 } }),
          { status: 200 },
        );
      } finally {
        replicaInFlight -= 1;
      }
    };
    const tightReplicaCouncil = buildHostedCouncil({ id: 'CI-CLOUD-TIGHT-REPLICAS', budgetCapUsd: 0.16 });
    await store.saveCouncil(tightReplicaCouncil);
    const br1 = new HostedCloudSeatRunner(store, () => {}, { anthropicApiKey: 'a', openaiApiKey: 'o', geminiApiKey: 'g', fetchImpl: budgetReplicaFetch });
    const br2 = new HostedCloudSeatRunner(store, () => {}, { anthropicApiKey: 'a', openaiApiKey: 'o', geminiApiKey: 'g', fetchImpl: budgetReplicaFetch });
    await Promise.all([br1.dispatchForCouncil(tightReplicaCouncil.id), br2.dispatchForCouncil(tightReplicaCouncil.id)]);
    expect(replicaMaxInFlight).toBe(1);
    expect(budgetReplicaCalls).toBe(1);

    // 6. Structured JSON enforcement: Anthropic tool_use response, OpenAI gpt-4.1-mini strict json_schema (no reasoning_effort), Gemini responseMimeType
    let sawAnthropicToolChoice = false;
    let sawOpenAiJsonSchema = false;
    let sawOpenAiReasoningEffort = false;
    let sawGeminiMimeJson = false;
    const structuredFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes('api.anthropic.com')) {
        if (parsedBody.tool_choice && Array.isArray(parsedBody.tools)) sawAnthropicToolChoice = true;
        const toolName = (parsedBody.tool_choice as { name?: string } | undefined)?.name;
        const toolInput =
          toolName === 'emit_chair_draft'
            ? {
                markdown: '# Draft v1\nStructured tool output.',
                whatCouldChange: 'New evidence',
                versionNote: 'v1',
                // Stray contribution ID returned on initial Draft v1 when findings is empty should not abort synthesis
                dispositions: [{ findingId: 'ctr_stray_id', decision: 'accepted', reason: 'incorporated' }],
              }
            : { summary: 'Claude tool summary', body: 'Contains ```code``` fences safely.' };
        return new Response(
          JSON.stringify({ content: [{ type: 'tool_use', name: toolName, input: toolInput }], usage: { input_tokens: 400, output_tokens: 100 } }),
          { status: 200 },
        );
      }
      if (url.includes('api.openai.com')) {
        const rf = parsedBody.response_format as { type?: string; json_schema?: { strict?: boolean; schema?: { additionalProperties?: boolean } } } | undefined;
        if (rf?.type === 'json_schema' && rf.json_schema?.strict === true && rf.json_schema.schema?.additionalProperties === false) {
          sawOpenAiJsonSchema = true;
        }
        if ('reasoning_effort' in parsedBody) sawOpenAiReasoningEffort = true;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'OpenAI summary', body: 'OpenAI body' }) } }], usage: { prompt_tokens: 400, completion_tokens: 100 } }),
          { status: 200 },
        );
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        const gc = parsedBody.generationConfig as { responseMimeType?: string } | undefined;
        if (gc?.responseMimeType === 'application/json') sawGeminiMimeJson = true;
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: 'Gemini summary', body: 'Gemini body' }) }] } }], usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 100 } }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    };
    const structuredCouncil = buildHostedCouncil({ id: 'CI-CLOUD-STRUCTURED', budgetCapUsd: 2 });
    await store.saveCouncil(structuredCouncil);
    const structuredRunner = new HostedCloudSeatRunner(store, () => {}, {
      anthropicApiKey: 'a',
      openaiApiKey: 'o',
      geminiApiKey: 'g',
      fetchImpl: structuredFetch,
    });
    const structuredOut = await structuredRunner.dispatchForCouncil(structuredCouncil.id);
    expect(structuredOut.ranProposers).toBe(3);
    expect(structuredOut.ranChair).toBe(true);
    expect(sawAnthropicToolChoice).toBe(true);
    expect(sawOpenAiJsonSchema).toBe(true);
    expect(sawOpenAiReasoningEffort).toBe(false);
    expect(sawGeminiMimeJson).toBe(true);
  });

  it('recovers malformed proposer/critic JSON via 1 budget-reserved retry and retires failed R1 proposers cleanly', async () => {
    const store = new MemoryCouncilStore();
    await store.init();
    let openaiR1Calls = 0;
    let openaiR2Calls = 0;
    const retryFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const bodyStr = init?.body ? String(init.body) : '';
      const parsedBody = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};
      if (url.includes('api.anthropic.com')) {
        const toolName = (parsedBody.tool_choice as { name?: string } | undefined)?.name;
        const msgContent = JSON.stringify(parsedBody.messages ?? '');
        const ids = [...new Set([...msgContent.matchAll(/fnd_[a-z0-9]+/g)].map((m) => m[0]))];
        const toolInput =
          toolName === 'emit_chair_draft'
            ? { markdown: ids.length ? '# Draft v2\nResolved.' : '# Draft v1\nInitial.', whatCouldChange: 'New evidence', versionNote: ids.length ? 'v2' : 'v1', gateOutcomeHint: 'ready_to_accept', dispositions: ids.map((id) => ({ findingId: id, decision: 'accepted', reason: 'Addressed' })) }
            : toolName === 'emit_critique'
              ? { summary: 'Looks good', body: 'No blockers.', signOff: true, findings: [] }
              : { summary: 'Claude R1', body: 'Claude proposal.' };
        return new Response(JSON.stringify({ content: [{ type: 'tool_use', name: toolName, input: toolInput }], usage: { input_tokens: 300, output_tokens: 90 } }), { status: 200 });
      }
      if (url.includes('api.openai.com')) {
        const rfName = (parsedBody.response_format as { json_schema?: { name?: string } } | undefined)?.json_schema?.name;
        if (rfName === 'council_critic') {
          openaiR2Calls += 1;
          const payload = openaiR2Calls === 1
            ? { summary: 'Incomplete', body: 'Missing fix', signOff: false, findings: [{ severity: 'P1', summary: 'Gap', evidence: 'Seen', proposedFix: '' }] }
            : { summary: 'Found 1 P1', body: 'Needs check.', signOff: false, findings: [{ severity: 'P1', summary: 'Add budget note', evidence: 'Missing in v1', proposedFix: 'Add explicit budget section', citedUrls: [] }] };
          return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }], usage: { prompt_tokens: 300, completion_tokens: 80 } }), { status: 200 });
        }
        openaiR1Calls += 1;
        const content = openaiR1Calls === 1 ? 'not valid json {' : JSON.stringify({ summary: 'OpenAI R1 recovered', body: 'OpenAI proposal.' });
        return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 300, completion_tokens: 80 } }), { status: 200 });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        const payload = bodyStr.includes('latestDraft') ? { summary: 'Gemini ok', body: 'Endorsed.', signOff: true, findings: [] } : { summary: 'Gemini R1', body: 'Gemini proposal.' };
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }], usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 80 } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const thoroughCouncil = { ...buildHostedCouncil({ id: 'CI-CLOUD-RETRY-RECOVER', budgetCapUsd: 10 }), deliberationDepth: 'thorough' as const };
    await store.saveCouncil(thoroughCouncil);
    const runner = new HostedCloudSeatRunner(store, () => {}, { anthropicApiKey: 'a', openaiApiKey: 'o', geminiApiKey: 'g', fetchImpl: retryFetch });
    await runner.dispatchForCouncil(thoroughCouncil.id);
    const recovered = (await store.getCouncil(thoroughCouncil.id))!;
    expect(openaiR1Calls).toBe(2);
    expect(openaiR2Calls).toBe(2);
    expect(recovered.drafts.length).toBe(2);
    expect(recovered.status).toBe('ready_to_accept');

    const twoOfThreeCouncil = buildHostedCouncil({ id: 'CI-CLOUD-2OF3-R1', budgetCapUsd: 5 });
    await store.saveCouncil(twoOfThreeCouncil);
    const r1FailRunner = new HostedCloudSeatRunner(store, () => {}, {
      anthropicApiKey: 'a', openaiApiKey: 'o', geminiApiKey: 'g',
      fetchImpl: (input, init) => String(input).includes('generativelanguage.googleapis.com') ? Promise.resolve(new Response('err', { status: 500 })) : retryFetch(input, init),
    });
    const r1FailOut = await r1FailRunner.dispatchForCouncil(twoOfThreeCouncil.id);
    const afterTwoOfThree = (await store.getCouncil(twoOfThreeCouncil.id))!;
    expect(r1FailOut.ranProposers).toBe(2);
    expect(r1FailOut.ranChair).toBe(true);
    expect(afterTwoOfThree.status).toBe('ready_to_accept');
    expect(afterTwoOfThree.drafts.length).toBe(1);
    expect(afterTwoOfThree.assignments.find((a) => a.seatId === 'cloud-gemini')?.status).toBe('timed_out');
  });
});
