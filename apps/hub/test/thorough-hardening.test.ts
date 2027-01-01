import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { closeBlindRound, createCouncil, proposeDraft, steerCouncil, submitContribution } from '@councilit/shared';
import { HostedCloudSeatRunner, resolveModelRate } from '../src/cloud-seats.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Hosted Thorough Mode, Round-3 Cliff & Issue #14 Security Hardening', () => {
  let hub: HubInstance | null = null;

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  it('runs Thorough Mode end-to-end (Blind R1 -> Draft v1 -> R2 Critique -> Draft v2 with Quorate dispositions) and stops at Round 2', async () => {
    const store = new MemoryCouncilStore();
    let chairCallCount = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const bodyStr = String(init?.body ?? '');
      if (url.includes('api.anthropic.com')) {
        const reqJson = JSON.parse(bodyStr) as { max_tokens?: number; messages?: Array<{ content?: string }> };
        if (bodyStr.includes('emit_chair_draft')) {
          expect(reqJson.max_tokens).toBe(16384);
          chairCallCount += 1;
          const usrJson = JSON.parse(reqJson.messages?.[0]?.content ?? '{}') as { openBlockingFindings?: Array<{ id: string }> };
          const dispositions = (usrJson.openBlockingFindings ?? []).map((f) => ({
            findingId: f.id,
            decision: 'accepted',
            reason: 'Incorporated verified cost constraint into Draft v2.',
          }));
          return new Response(
            JSON.stringify({
              content: [{
                type: 'tool_use',
                input: {
                  markdown: chairCallCount === 1 ? '# Draft v1\nInitial pick: Option A.' : '# Draft v2\nRevised pick: Option A with battery check.',
                  whatCouldChange: 'Battery recall.',
                  versionNote: chairCallCount === 1 ? 'Draft v1' : 'Draft v2 resolving critiques',
                  gateOutcomeHint: 'ready_to_accept',
                  dispositions,
                },
              }],
              usage: { input_tokens: 400, output_tokens: 200 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            content: [{ type: 'tool_use', input: { summary: 'Claude R1', body: 'Option A is strongest.' } }],
            usage: { input_tokens: 300, output_tokens: 120 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('api.openai.com')) {
        const isCritic = bodyStr.includes('adversarial Round-2 peer critic');
        const reqBody = JSON.parse(bodyStr) as { max_completion_tokens?: number };
        expect(reqBody.max_completion_tokens).toBe(8192);
        const payload = isCritic
          ? {
              summary: 'OpenAI R2 critique: missing battery lifespan check.',
              body: 'Draft v1 omits battery replacement cost.',
              signOff: false,
              findings: [{ severity: 'P1', summary: 'Missing battery cost', evidence: '$400 replacement after 3yr', proposedFix: 'Add 3yr TCO note', citedUrls: [] }],
            }
          : { summary: 'OpenAI R1', body: 'Compare Option A vs Option B.' };
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }], usage: { prompt_tokens: 300, completion_tokens: 150 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const isCritic = bodyStr.includes('adversarial Round-2 peer critic');
      const reqBody = JSON.parse(bodyStr) as { generationConfig?: { maxOutputTokens?: number; responseSchema?: { required?: string[] } } };
      // Thorough Gemini adds thinkingBudget (4096) to maxOutputTokens (8192) so reasoning never truncates JSON.
      expect(reqBody.generationConfig?.maxOutputTokens).toBe(8192 + 4096);
      expect(reqBody.generationConfig?.responseSchema?.required).toEqual(
        isCritic ? ['summary', 'body', 'signOff', 'findings'] : ['summary', 'body'],
      );
      const payload = isCritic
        ? { summary: 'Gemini R2 sign-off', body: 'No blocking gaps found.', signOff: true, findings: [] }
        : { summary: 'Gemini R1', body: 'Option A wins on durability.' };
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }], usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 120 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const council = createCouncil({
      id: 'CI-THOROUGH-1',
      workspaceId: 'angel',
      title: 'Thorough Cloud Test',
      problem: 'Compare Option A vs Option B with 3-year total cost.',
      allowPaidCloudSeats: true,
      deliberationDepth: 'thorough',
      budgetCapUsd: 2,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'byok_api', role: 'proposer' },
        { seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    expect(council.maxRounds).toBe(2);
    await store.saveCouncil(council);

    const runner = new HostedCloudSeatRunner(store, () => undefined, {
      anthropicApiKey: 'test-a',
      openaiApiKey: 'test-o',
      geminiApiKey: 'test-g',
      fetchImpl: mockFetch,
    });
    await runner.dispatchForCouncil(council.id);

    const final = (await store.getCouncil(council.id))!;
    expect(final.drafts).toHaveLength(2);
    expect(final.round).toBe(2);
    expect(final.status).toBe('ready_to_accept');
    expect(final.findings).toHaveLength(1);
    expect(final.findings[0].status).toBe('accepted');
    expect(final.drafts[1].dispositions).toHaveLength(1);
    expect(final.drafts[1].markdown).toContain('Draft v2');
  });

  it('enforces model-specific ceiling rates, CSP headers, and strips non-admin vendorVerified', async () => {
    expect(resolveModelRate('gpt-4.1-mini').known).toBe(true);
    expect(resolveModelRate('gpt-4.1-mini').outUsd).toBe(1.6);
    expect(resolveModelRate('claude-opus-4-6').outUsd).toBe(25.0);
    expect(resolveModelRate('claude-haiku-4-5').outUsd).toBe(5.0);
    expect(resolveModelRate('constructor').known).toBe(false);
    expect(resolveModelRate('gpt-4.1-pro').known).toBe(false);
    expect(resolveModelRate('custom-mystery-model')).toEqual({ inUsd: 30, outUsd: 120, known: false });

    const store = new MemoryCouncilStore();
    hub = createHubApp({
      store,
      publicBaseUrl: 'http://127.0.0.1:0',
      ownerAdminKey: 'owner-secret',
      googleAuth: {
        clientId: 'g-id',
        clientSecret: 'g-sec',
        sessionSecret: 'sess-secret',
        userWorkspaces: { 'angel@example.com': ['angel', 'family'] },
      },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    // Security & CSP headers on every response
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(healthRes.headers.get('x-frame-options')).toBe('DENY');
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');

    // Non-admin Google session cannot self-attest vendorVerified=true on non-hosted seats
    const { createHmac } = await import('node:crypto');
    await store.saveUserSession({
      id: 'sess-angel',
      email: 'angel@example.com',
      name: 'Angel',
      picture: null,
      allowedWorkspaces: ['angel', 'family'],
      isAdmin: false,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
    });
    const sig = createHmac('sha256', 'sess-secret').update('sess-angel').digest('base64url');
    const createRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `ci_session=sess-angel.${sig}` },
      body: JSON.stringify({
        workspaceId: 'angel',
        title: 'Spoof Test',
        problem: 'Attempt to spoof vendorVerified as non-admin.',
        chairSeatId: 'chair-1',
        seats: [
          { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', vendorVerified: true, wakeMode: 'manual', role: 'chair' },
          { seatId: 'p1', displayName: 'Peer', vendor: 'openai', vendorVerified: true, wakeMode: 'manual', role: 'proposer' },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { council } = (await createRes.json()) as { council: { seats: Array<{ vendorVerified?: boolean }> } };
    expect(council.seats.every((s) => s.vendorVerified === false)).toBe(true);
  });

  it('degrades Thorough councils when a Round-2 critic fails even after Draft v2 resolves peer P1s', async () => {
    const store = new MemoryCouncilStore();
    let chairCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const bodyStr = String(init?.body ?? '');
      if (url.includes('api.anthropic.com')) {
        chairCalls += 1;
        const reqJson = JSON.parse(bodyStr) as { messages?: Array<{ content?: string }> };
        const usrJson = JSON.parse(reqJson.messages?.[0]?.content ?? '{}') as { openBlockingFindings?: Array<{ id: string }> };
        const dispositions = (usrJson.openBlockingFindings ?? []).map((f) => ({
          findingId: f.id,
          decision: 'accepted',
          reason: 'Resolved OpenAI P1 in Draft v2.',
        }));
        return new Response(
          JSON.stringify({
            content: [{
              type: 'tool_use',
              input: {
                markdown: chairCalls === 1 ? '# Draft v1' : '# Draft v2',
                whatCouldChange: 'New evidence.',
                versionNote: `Draft v${chairCalls}`,
                gateOutcomeHint: 'ready_to_accept',
                dispositions,
              },
            }],
            usage: { input_tokens: 200, output_tokens: 100 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('api.openai.com')) {
        const isCritic = bodyStr.includes('adversarial Round-2 peer critic');
        const reqBody = JSON.parse(bodyStr) as { max_completion_tokens?: number };
        expect(reqBody.max_completion_tokens).toBe(8192);
        const payload = isCritic
          ? {
              summary: 'P1 gap found',
              body: 'Needs cost breakdown.',
              signOff: false,
              findings: [{ severity: 'P1', summary: 'Missing TCO', evidence: 'No year-3 cost', proposedFix: 'Add TCO', citedUrls: [] }],
            }
          : { summary: 'OpenAI R1', body: 'Option A.' };
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }], usage: { prompt_tokens: 150, completion_tokens: 80 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      // Gemini succeeds in Round 1, fails with HTTP 500 during Round-2 critique
      if (bodyStr.includes('adversarial Round-2 peer critic')) {
        return new Response(JSON.stringify({ error: { message: 'upstream error' } }), { status: 500 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: 'Gemini R1', body: 'Option B.' }) }] } }],
          usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 80 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const council = createCouncil({
      id: 'CI-THOROUGH-PARTIAL-FAIL',
      workspaceId: 'angel',
      title: 'Partial Critic Failure',
      problem: 'Verify failed Thorough critic prevents clean pass after Draft v2.',
      allowPaidCloudSeats: true,
      deliberationDepth: 'thorough',
      budgetCapUsd: 2,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'byok_api', role: 'proposer' },
        { seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    await store.saveCouncil(council);
    const runner = new HostedCloudSeatRunner(store, () => undefined, {
      anthropicApiKey: 'test-a',
      openaiApiKey: 'test-o',
      geminiApiKey: 'test-g',
      fetchImpl: mockFetch,
    });
    await runner.dispatchForCouncil(council.id);

    const final = (await store.getCouncil(council.id))!;
    expect(final.drafts).toHaveLength(2);
    expect(final.findings).toHaveLength(1);
    expect(final.findings[0].status).toBe('accepted');
    expect(final.status).toBe('degraded');
  });

  it('retries paused hosted critiques on resume and never runs hosted critics beyond Round 2', async () => {
    const store = new MemoryCouncilStore();
    let pausedOnce = false;
    let openaiCriticCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const bodyStr = String(init?.body ?? '');
      if (url.includes('api.anthropic.com')) {
        return new Response(
          JSON.stringify({
            content: [{
              type: 'tool_use',
              input: {
                markdown: '# Draft v1',
                whatCouldChange: 'Evidence.',
                versionNote: 'Draft v1',
                gateOutcomeHint: 'ready_to_accept',
                dispositions: [],
              },
            }],
            usage: { input_tokens: 200, output_tokens: 100 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('api.openai.com')) {
        const isCritic = bodyStr.includes('adversarial Round-2 peer critic');
        if (isCritic) {
          openaiCriticCalls += 1;
          if (!pausedOnce) {
            pausedOnce = true;
            const live = (await store.getCouncil('CI-THOROUGH-PAUSE'))!;
            live.paused = true;
            await store.saveCouncil(live);
          }
        }
        const payload = isCritic
          ? { summary: 'OpenAI sign-off', body: 'Looks solid.', signOff: true, findings: [] }
          : { summary: 'OpenAI R1', body: 'Option A.' };
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }], usage: { prompt_tokens: 120, completion_tokens: 60 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const isCritic = bodyStr.includes('adversarial Round-2 peer critic');
      const payload = isCritic
        ? { summary: 'Gemini sign-off', body: 'Agreed.', signOff: true, findings: [] }
        : { summary: 'Gemini R1', body: 'Option A.' };
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 60 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const council = createCouncil({
      id: 'CI-THOROUGH-PAUSE',
      workspaceId: 'angel',
      title: 'Pause Resume Critique',
      problem: 'Ensure pausing mid-critique retries cleanly on resume.',
      allowPaidCloudSeats: true,
      deliberationDepth: 'thorough',
      budgetCapUsd: 2,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'byok_api', role: 'proposer' },
        { seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    await store.saveCouncil(council);
    const runner = new HostedCloudSeatRunner(store, () => undefined, {
      anthropicApiKey: 'test-a',
      openaiApiKey: 'test-o',
      geminiApiKey: 'test-g',
      fetchImpl: mockFetch,
    });
    await runner.dispatchForCouncil(council.id);
    const pausedState = (await store.getCouncil(council.id))!;
    expect(pausedState.paused).toBe(true);
    expect(pausedState.status).toBe('critiquing');

    // Resume and verify the interrupted critique retries and converges cleanly
    pausedState.paused = false;
    await store.saveCouncil(pausedState);
    await runner.dispatchForCouncil(council.id);
    const resumedState = (await store.getCouncil(council.id))!;
    expect(openaiCriticCalls).toBe(2);
    expect(resumedState.status).toBe('ready_to_accept');

    // Round-3 cliff guard: hosted critics must never execute when round > 2
    resumedState.maxRounds = 3;
    resumedState.round = 3;
    resumedState.status = 'critiquing';
    resumedState.assignments.push({
      id: 'asgn_r3_test',
      councilId: resumedState.id,
      seatId: 'cloud-openai',
      round: 3,
      phase: 'critiquing',
      briefRevision: resumedState.briefRevision,
      draftHash: resumedState.drafts[0].draftHash,
      attemptId: 'att_r3_test',
      status: 'active',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
      cursor: resumedState.nextCursor++,
    });
    await store.saveCouncil(resumedState);
    const callsBeforeR3 = openaiCriticCalls;
    await runner.dispatchForCouncil(council.id);
    expect(openaiCriticCalls).toBe(callsBeforeR3);
  });

  it('triggers Hub Chair revision even when all hosted critics fail after a manual peer posted a P1', async () => {
    const store = new MemoryCouncilStore();
    const council = createCouncil({
      id: 'CI-THOROUGH-HYBRID-FAIL',
      workspaceId: 'angel',
      title: 'Hybrid Critic Failure Chair Resume',
      problem: 'Ensure failed hosted critic does not strand Hub Chair revision.',
      allowPaidCloudSeats: true,
      deliberationDepth: 'thorough',
      budgetCapUsd: 2,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', vendorVerified: true, wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'manual-peer', displayName: 'Manual Peer', vendor: 'openai', vendorVerified: true, wakeMode: 'manual', role: 'proposer' },
        { seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', vendorVerified: true, wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    submitContribution(council, { seatId: 'manual-peer', expectedBriefRevision: 1, kind: 'proposal', summary: 'Manual R1', body: 'Option A.', vendorVerified: true });
    submitContribution(council, { seatId: 'cloud-gemini', expectedBriefRevision: 1, kind: 'proposal', summary: 'Gemini R1', body: 'Option B.', vendorVerified: true });
    if (council.status === 'round1_blind') closeBlindRound(council);
    proposeDraft(council, {
      chairSeatId: 'hub-chair',
      expectedBriefRevision: 1,
      markdown: '# Draft v1',
      whatCouldChange: 'Cost.',
      versionNote: 'Draft v1',
      openCritiqueRound: true,
      chairVendorVerified: true,
    });
    submitContribution(council, {
      seatId: 'manual-peer',
      expectedBriefRevision: 1,
      expectedDraftHash: council.drafts[0].draftHash,
      kind: 'critique',
      summary: 'Manual P1',
      body: 'Missing SLA.',
      findings: [{ severity: 'P1', summary: 'Missing SLA', evidence: 'No uptime target', proposedFix: 'Add 99.9% SLA', citedUrls: [] }],
      vendorVerified: true,
    });
    await store.saveCouncil(council);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const bodyStr = String(init?.body ?? '');
      if (url.includes('api.anthropic.com')) {
        const reqJson = JSON.parse(bodyStr) as { messages?: Array<{ content?: string }> };
        const usrJson = JSON.parse(reqJson.messages?.[0]?.content ?? '{}') as { openBlockingFindings?: Array<{ id: string }> };
        const dispositions = (usrJson.openBlockingFindings ?? []).map((f) => ({
          findingId: f.id,
          decision: 'accepted',
          reason: 'Added 99.9% SLA in Draft v2.',
        }));
        return new Response(
          JSON.stringify({
            content: [{ type: 'tool_use', input: { markdown: '# Draft v2\n99.9% SLA', whatCouldChange: 'SLA breach.', versionNote: 'Draft v2', gateOutcomeHint: 'ready_to_accept', dispositions } }],
            usage: { input_tokens: 180, output_tokens: 90 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: { message: 'gemini unavailable' } }), { status: 500 });
    };

    const runner = new HostedCloudSeatRunner(store, () => undefined, {
      anthropicApiKey: 'test-a',
      geminiApiKey: 'test-g',
      fetchImpl: mockFetch,
    });
    const res = await runner.dispatchForCouncil(council.id);
    expect(res.ranChair).toBe(true);
    const final = (await store.getCouncil(council.id))!;
    expect(final.drafts).toHaveLength(2);
    expect(final.findings[0].status).toBe('accepted');
    expect(final.status).toBe('degraded');

    // Owner steering during Round-2 critique revokes active critiques -> must NOT produce a clean pass
    const steered = createCouncil({
      id: 'CI-THOROUGH-STEER-BYPASS',
      workspaceId: 'angel',
      title: 'Steer Mid-Critique',
      problem: 'Verify steering during Round-2 critique cannot bypass Thorough review.',
      deliberationDepth: 'thorough',
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', vendorVerified: true, wakeMode: 'manual', role: 'chair' },
        { seatId: 'p1', displayName: 'OpenAI', vendor: 'openai', vendorVerified: true, wakeMode: 'manual', role: 'proposer' },
        { seatId: 'p2', displayName: 'Gemini', vendor: 'google', vendorVerified: true, wakeMode: 'manual', role: 'proposer' },
      ],
    });
    submitContribution(steered, { seatId: 'p1', expectedBriefRevision: 1, kind: 'proposal', summary: 'A', body: 'Option A', vendorVerified: true });
    submitContribution(steered, { seatId: 'p2', expectedBriefRevision: 1, kind: 'proposal', summary: 'B', body: 'Option B', vendorVerified: true });
    if (steered.status === 'round1_blind') closeBlindRound(steered);
    proposeDraft(steered, { chairSeatId: 'hub-chair', expectedBriefRevision: 1, markdown: '# v1', whatCouldChange: 'x', versionNote: 'v1', openCritiqueRound: true, chairVendorVerified: true });
    expect(steered.status).toBe('critiquing');
    steerCouncil(steered, 'owner', 'Add strict budget cap');
    proposeDraft(steered, { chairSeatId: 'hub-chair', expectedBriefRevision: 2, markdown: '# v2', whatCouldChange: 'x', versionNote: 'v2', openCritiqueRound: false, chairVendorVerified: true });
    expect(steered.status).toBe('degraded');
  });
});
