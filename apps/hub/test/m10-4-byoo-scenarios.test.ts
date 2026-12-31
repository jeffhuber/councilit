import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { computeAssuranceLevel, getAssuranceSummary } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

async function mcpCall(baseUrl: string, token: string, method: string, params?: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: { content?: Array<{ text: string }> };
    error?: { code: number; message: string; data?: { code?: string; blockerCode?: string; remediation?: string } };
  };
}

function parseResult<T = Record<string, unknown>>(rpc: Awaited<ReturnType<typeof mcpCall>>): T {
  expect(rpc.error).toBeUndefined();
  return JSON.parse(rpc.result!.content![0].text) as T;
}

describe('M10.4: 15-Scenario CI-308110 & BYOO Acceptance Suite', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('scenarios 1-9: T3+Devin CI-308110 incident, room-locked Chair detection, 4-proposal import, impersonation guard, non-destructive recovery, handoff adoption & idempotency', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    // Scenario 3 setup: legacy Devin token locked to CI-PILOT-SUV
    const suvLockedDevinToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: 'CI-PILOT-SUV', seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    })).rawToken;
    // Unattested T3 OAuth owner token colliding with seated 'chatgpt'
    const t3OAuthToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'chatgpt',
      vendor: 'custom', modelId: 'vendor-managed', scopes: ['council:read', 'council:post', 'council:owner'],
    })).rawToken;

    // Scenario 1 + 9: T3 initiates council with Devin as independent Chair + idempotent retry
    const startArgs = {
      title: 'BYOO Architecture Integration', problem: 'Integrate Council It across interchangeable orchestrators.',
      panel: 'manual', chair: 'devin-council-bot', orchestrator: 't3-code', idempotency_key: 'ci-308110-sim',
    };
    const s1 = parseResult<{ councilId: string; deduplicated: boolean; chairReadiness: { ready: boolean; blockerCode: string } }>(
      await mcpCall(baseUrl, t3OAuthToken, 'tools/call', { name: 'council_start', arguments: startArgs }),
    );
    const s1Dup = parseResult<{ councilId: string; deduplicated: boolean }>(
      await mcpCall(baseUrl, t3OAuthToken, 'tools/call', { name: 'council_start', arguments: startArgs }),
    );
    expect([s1.deduplicated, s1Dup.deduplicated, s1Dup.councilId]).toEqual([false, true, s1.councilId]);
    expect([s1.chairReadiness.ready, s1.chairReadiness.blockerCode]).toEqual([false, 'TOKEN_ROOM_MISMATCH']);
    const cid = s1.councilId;

    // Scenario 5 & 6: T3 imports 4 external proposals; unverified attribution & 0 verified vendors preserved
    const imported = parseResult<{ importedCount: number; acceptedCount: number; assurance: { verifiedVendorCount: number; relayedContributionCount: number } }>(
      await mcpCall(baseUrl, t3OAuthToken, 'tools/call', {
        name: 'council_post',
        arguments: {
          council_id: cid, expected_brief_revision: 1,
          external_metadata: { sourceOrchestrator: 't3-code', sourceHarness: 'codex-cos' },
          external_entries: [
            { kind: 'proposal', summary: 'Claude view', body: 'Separate Chair and Orchestrator.', external_metadata: { claimedParticipant: 'Claude', claimedModel: 'claude-opus-5.6' } },
            { kind: 'proposal', summary: 'Codex view', body: 'Keep Hub state authoritative.', external_metadata: { claimedParticipant: 'Codex', claimedModel: 'gpt-5-codex' } },
            { kind: 'proposal', summary: 'Gemini view', body: 'Require exact-hash PII ack.', external_metadata: { claimedParticipant: 'Gemini', claimedModel: 'gemini-4-neon' } },
            { kind: 'proposal', summary: 'Grok view', body: 'Preserve non-quorum provenance.', external_metadata: { claimedParticipant: 'Grok', claimedModel: 'grok-4.7' } },
          ],
        },
      }),
    );
    expect([imported.importedCount, imported.acceptedCount, imported.assurance.verifiedVendorCount, imported.assurance.relayedContributionCount]).toEqual([4, 4, 0, 4]);

    // Scenario 7: T3 unattested OAuth token cannot impersonate verified Chair or seated vendor
    await mcpCall(baseUrl, t3OAuthToken, 'tools/call', { name: 'council_unseal', arguments: { council_id: cid } });
    const impersonate = await mcpCall(baseUrl, t3OAuthToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: { council_id: cid, expected_brief_revision: 1, expected_draft_hash: null, markdown: '## Spoof', what_could_change: 'N/A', version_note: 'spoof' },
    });
    expect(['ONLY_CHAIR_CAN_WRITE', 'VENDOR_MISMATCH']).toContain(impersonate.error?.data?.code);

    // Scenario 2 & 3: Webhook HTTP 200 delivered, room-locked Devin token refused access, lease expires -> degraded
    const devinDenied = await mcpCall(baseUrl, suvLockedDevinToken, 'tools/call', { name: 'council_read', arguments: { council_id: cid } });
    expect(devinDenied.error?.data?.code).toBe('FORBIDDEN_ROOM');
    const cStalled = (await store.getCouncil(cid))!;
    cStalled.handoffTrace.push({ id: 'tr_w200', councilId: cid, seatId: 'devin-council-bot', round: 1, stage: 'wake_sent', detail: 'devin_webhook: HTTP 200', createdAt: new Date().toISOString() });
    cStalled.assignments.filter((a) => a.seatId === 'devin-council-bot').forEach((a) => { a.status = 'timed_out'; a.leaseExpiresAt = new Date(Date.now() - 1000).toISOString(); });
    cStalled.status = 'degraded';
    await store.saveCouncil(cStalled, 'test.degraded', 'owner');

    // Inbox & REST diagnostics pinpoint TOKEN_ROOM_MISMATCH
    const inboxBlocked = parseResult<{ councils: Array<{ councilId: string; blockerCode: string }> }>(
      await mcpCall(baseUrl, t3OAuthToken, 'tools/call', { name: 'council_inbox', arguments: { needs_attention_only: true } }),
    );
    expect(inboxBlocked.councils[0]).toMatchObject({ councilId: cid, blockerCode: 'TOKEN_ROOM_MISMATCH' });

    // Scenario 4: Repair Chair auth with workspace-scoped council:chair token + non-destructive council_recover (briefRevision stays 1)
    const repairedDevinToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    })).rawToken;
    // Before recovery, with valid token now present, blockerCode reflects WAKE_UNACKNOWLEDGED
    const diagAfterToken = (await (await fetch(`${baseUrl}/api/councils/${cid}`, { headers: { Authorization: 'Bearer owner-secret' } })).json()) as { diagnostics: { blockerCode: string } };
    expect(diagAfterToken.diagnostics.blockerCode).toBe('WAKE_UNACKNOWLEDGED');

    const recovered = parseResult<{ recovered: boolean; briefRevision: number; assignmentId: string; chairReadiness: { ready: boolean } }>(
      await mcpCall(baseUrl, t3OAuthToken, 'tools/call', { name: 'council_recover', arguments: { council_id: cid, action: 'retry_assignment', expected_brief_revision: 1 } }),
    );
    expect([recovered.recovered, recovered.briefRevision, recovered.chairReadiness.ready]).toEqual([true, 1, true]);
    expect((await store.getCouncil(cid))!.contributions.filter((c) => c.kind === 'proposal').every((c) => !c.stale)).toBe(true);

    // Scenario 8 & 9: Idempotent orchestrator-to-Chair handoff -> Chair reads -> Chair adopts into Draft v1 -> acted_on
    const handoffPayload = {
      council_id: cid, expected_brief_revision: 1, idempotency_key: 'hof-308110',
      preliminary_synthesis: '## Proposed Architecture\nSeparate Orchestrator from Chair.',
      disagreements: ['Persistent vs ephemeral Chair tokens'],
      external_critiques: ['Attacked split-brain state ownership'],
      source_orchestrator: 't3-code',
    };
    const h1 = parseResult<{ deduplicated: boolean; handoff: { id: string; status: string } }>(
      await mcpCall(baseUrl, t3OAuthToken, 'tools/call', { name: 'council_handoff', arguments: handoffPayload }),
    );
    const h2 = parseResult<{ deduplicated: boolean; handoff: { id: string } }>(
      await mcpCall(baseUrl, t3OAuthToken, 'tools/call', { name: 'council_handoff', arguments: handoffPayload }),
    );
    expect([h1.deduplicated, h2.deduplicated, h2.handoff.id]).toEqual([false, true, h1.handoff.id]);

    const chairRead = parseResult<{ pendingHandoffs: Array<{ status: string; trustLevel: string }> }>(
      await mcpCall(baseUrl, repairedDevinToken, 'tools/call', { name: 'council_read', arguments: { council_id: cid } }),
    );
    expect(chairRead.pendingHandoffs[0]).toMatchObject({ status: 'read', trustLevel: 'untrusted_peer_data' });

    const draft1 = parseResult<{ draft: { version: number; draftHash: string } }>(
      await mcpCall(baseUrl, repairedDevinToken, 'tools/call', {
        name: 'council_propose_draft',
        arguments: {
          council_id: cid, assignment_id: recovered.assignmentId, expected_brief_revision: 1, expected_draft_hash: null,
          markdown: '## Canonical Architecture\nAdopt BYOO separation with Hub-owned state.',
          what_could_change: 'Live pilot evidence.', version_note: 'Chair-reviewed Draft v1',
        },
      }),
    );
    const afterDraft = (await store.getCouncil(cid))!;
    expect([draft1.draft.version, afterDraft.handoffs![0].status]).toEqual([1, 'acted_on']);
    expect(computeAssuranceLevel(afterDraft)).toBe('externally_deliberated_chair_reviewed');
    expect(getAssuranceSummary(afterDraft).verifiedVendorCount).toBe(1);

    // Imported external critique with P1 finding still blocks whitewashing via Quorate
    const extCrit = parseResult<{ accepted: boolean; contribution: { findings: Array<{ id: string }> } }>(
      await mcpCall(baseUrl, t3OAuthToken, 'tools/call', {
        name: 'council_post',
        arguments: {
          council_id: cid, expected_brief_revision: 1, expected_draft_hash: draft1.draft.draftHash,
          kind: 'critique', provenance: 'relayed_by_orchestrator',
          summary: 'External critique', body: 'Need explicit recovery audit trace.',
          findings: [{ severity: 'P1', summary: 'Missing recovery audit note', evidence: 'Section omitted', proposedFix: 'Document recovery trace.' }],
        },
      }),
    );
    expect(extCrit.accepted).toBe(true);
    const whitewash = await mcpCall(baseUrl, repairedDevinToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: { council_id: cid, expected_brief_revision: 1, expected_draft_hash: draft1.draft.draftHash, markdown: '## v2', what_could_change: 'N/A', version_note: 'v2' },
    });
    expect(whitewash.error?.data?.code).toBe('QUORATE_DROPPED_FINDING');
  });

  it('scenarios 10-15: disconnect-resilient completion, mid-council orchestrator handoff, CAS steer & stale rejection, cross-workspace isolation & standalone operation', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('api.anthropic.com')) {
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ summary: 'Claude R1', body: 'Recommend Option A.', markdown: '## Decision Memo\nAdopt Option A.', whatCouldChange: 'New cost data.', versionNote: 'v1', dispositions: [], gateOutcomeHint: 'ready_to_accept' }) }],
          usage: { input_tokens: 80, output_tokens: 60 },
        }), { status: 200 });
      }
      if (url.includes('api.openai.com')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ summary: 'OpenAI R1', body: 'Recommend Option A with telemetry.' }) } }],
          usage: { prompt_tokens: 80, completion_tokens: 50 },
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    const store = new MemoryCouncilStore();
    hub = createHubApp({
      store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret',
      cloudProviders: { anthropicApiKey: 'sk-ant-test', openaiApiKey: 'sk-openai-test', fetchImpl: mockFetch },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    // Two distinct authorized orchestrators in 'personal' (no T3 Code or Code Mower required — Scenario 15)
    const orchA = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'orch-alpha',
      vendor: 'custom', modelId: 'vendor-managed', scopes: ['council:read', 'council:post', 'council:owner'],
    })).rawToken;
    const orchB = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'orch-beta',
      vendor: 'custom', modelId: 'vendor-managed', scopes: ['council:read', 'council:post', 'council:owner'],
    })).rawToken;
    const otherWsToken = (await hub.auth.issueSeatToken({
      workspaceId: 'other_ws', councilId: null, seatId: 'orch-other',
      vendor: 'custom', modelId: 'vendor-managed', scopes: ['council:read', 'council:post', 'council:owner'],
    })).rawToken;

    // Scenario 11 & 15: Orchestrator A starts autonomous council and disconnects; Hub finishes to ready_to_accept
    const started = parseResult<{ councilId: string; panelResolved: string; chairSeatId: string }>(
      await mcpCall(baseUrl, orchA, 'tools/call', {
        name: 'council_start',
        arguments: { title: 'Cross-Orchestrator Pilot', problem: 'Choose Option A vs B.', deliberationDepth: 'quick', allowPaidCloudSeats: true, budgetCapUsd: 2, orchestrator: 'orch-alpha' },
      }),
    );
    expect([started.panelResolved, started.chairSeatId]).toEqual(['hosted_cloud', 'hub-chair']);
    const cid = started.councilId;

    const deadline = Date.now() + 5000;
    while ((await store.getCouncil(cid))?.status !== 'ready_to_accept' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect((await store.getCouncil(cid))?.status).toBe('ready_to_accept');

    // Scenario 14: Cross-workspace & non-owner unauthorized access rejected across read, recover, handoff, REST
    expect((await mcpCall(baseUrl, otherWsToken, 'tools/call', { name: 'council_read', arguments: { council_id: cid } })).error?.data?.code).toBe('FORBIDDEN_WORKSPACE');
    expect((await mcpCall(baseUrl, otherWsToken, 'tools/call', { name: 'council_recover', arguments: { council_id: cid, action: 'retry_assignment' } })).error?.data?.code).toBe('FORBIDDEN_WORKSPACE');
    expect((await mcpCall(baseUrl, otherWsToken, 'tools/call', { name: 'council_handoff', arguments: { council_id: cid, expected_brief_revision: 1, idempotency_key: 'xws', preliminary_synthesis: 'x' } })).error?.data?.code).toBe('FORBIDDEN_WORKSPACE');

    // Scenario 10 & 12: Orchestrator B takes over via council_inbox, steers with CAS guard, stale revision rejected
    const inboxB = parseResult<{ councils: Array<{ councilId: string; latestDraftHash: string; needsOwnerAction: boolean }> }>(
      await mcpCall(baseUrl, orchB, 'tools/call', { name: 'council_inbox', arguments: { needs_attention_only: true } }),
    );
    expect(inboxB.councils[0]).toMatchObject({ councilId: cid, needsOwnerAction: true });
    const steerOk = parseResult<{ briefRevision: number }>(
      await mcpCall(baseUrl, orchB, 'tools/call', { name: 'council_steer', arguments: { council_id: cid, message: 'Add rollback step.', expected_brief_revision: 1 } }),
    );
    expect(steerOk.briefRevision).toBe(2);
    const staleSteer = await mcpCall(baseUrl, orchA, 'tools/call', {
      name: 'council_steer', arguments: { council_id: cid, message: 'Stale steer from disconnected orch A', expected_brief_revision: 1 },
    });
    expect(staleSteer.error?.data?.code).toBe('STALE_BRIEF_REVISION');

    // Wait for autonomous rev 2 draft, then Orchestrator B accepts & retrieves completion contract + decisionRef (Scenario 13)
    const deadline2 = Date.now() + 5000;
    while (
      ((await store.getCouncil(cid))?.status !== 'ready_to_accept' || (await store.getCouncil(cid))?.drafts.at(-1)?.briefRevision !== 2) &&
      Date.now() < deadline2
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const rev2Draft = (await store.getCouncil(cid))!.drafts.at(-1)!;
    const accepted = parseResult<{ decisionRef: { councilId: string; draftHash: string; scope: string } }>(
      await mcpCall(baseUrl, orchB, 'tools/call', { name: 'council_accept', arguments: { council_id: cid, draft_hash: rev2Draft.draftHash } }),
    );
    expect(accepted.decisionRef).toMatchObject({ councilId: cid, draftHash: rev2Draft.draftHash, scope: 'text_only_no_external_action' });

    const finalRead = parseResult<{ completion: { terminal: boolean; assuranceLevel: string; decisionRef: { draftHash: string }; warRoomUrl: string } }>(
      await mcpCall(baseUrl, orchA, 'tools/call', { name: 'council_read', arguments: { council_id: cid } }),
    );
    expect(finalRead.completion).toMatchObject({
      terminal: true,
      assuranceLevel: 'verified_council',
      decisionRef: { draftHash: rev2Draft.draftHash },
      warRoomUrl: `https://councilit.ai/?council=${cid}`,
    });
  });
});
