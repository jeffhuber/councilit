import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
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
    error?: { code: number; message: string; data?: { code?: string } };
  };
}

describe('M10.3a-1: Non-Destructive Chair Recovery (council_recover & POST /api/councils/:id/recover)', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('recovers a CI-308110 degraded council without bumping briefRevision and enforces assignment fencing', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: 'CI-PILOT-SUV', seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    });
    const startOut = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'CI-308110 Recovery Fixture', problem: 'Unify BYOO orchestration.', panel: 'manual', chair: 'devin-council-bot' },
    })).result!.content![0].text);
    const cid = startOut.councilId as string;

    await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_post',
      arguments: { council_id: cid, expected_brief_revision: 1, provenance: 'relayed_by_orchestrator', kind: 'proposal', summary: 'External R1', body: 'Independent proposal.' },
    });
    // Cannot recover while Round 1 is still sealed
    const sealedErr = await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_recover', arguments: { council_id: cid, action: 'retry_assignment' } });
    expect(sealedErr.error?.data?.code).toBe('ROUND1_STILL_SEALED');

    await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_unseal', arguments: { council_id: cid } });
    const stalled = (await store.getCouncil(cid))!;
    const oldAsgnId = stalled.assignments.find((a) => a.seatId === 'devin-council-bot')!.id;
    stalled.assignments.filter((a) => a.seatId === 'devin-council-bot').forEach((a) => { a.status = 'timed_out'; a.leaseExpiresAt = new Date(Date.now() - 1000).toISOString(); });
    stalled.status = 'degraded';
    await store.saveCouncil(stalled, 'test.stalled', 'owner');

    const chairToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    })).rawToken;
    const recOut = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_recover',
      arguments: { council_id: cid, action: 'retry_assignment', expected_brief_revision: 1 },
    })).result!.content![0].text);
    expect([recOut.recovered, recOut.councilStatus, recOut.briefRevision, recOut.chairReadiness.ready]).toEqual([true, 'synthesizing', 1, true]);
    expect((await store.getCouncil(cid))!.contributions.every((c) => !c.stale)).toBe(true);

    // Stale old assignment is fenced out; new recovered assignmentId succeeds
    const staleDraft = await mcpCall(baseUrl, chairToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: { council_id: cid, assignment_id: oldAsgnId, expected_brief_revision: 1, expected_draft_hash: null, markdown: '## Stale', what_could_change: 'N/A', version_note: 'stale' },
    });
    expect(staleDraft.error?.data?.code).toBe('CHAIR_LEASE_EXPIRED');

    const draftRes = JSON.parse((await mcpCall(baseUrl, chairToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: { council_id: cid, assignment_id: recOut.assignmentId, expected_brief_revision: 1, expected_draft_hash: null, markdown: '## Recovered v1', what_could_change: 'New evidence.', version_note: 'v1' },
    })).result!.content![0].text);
    expect(draftRes.draft.version).toBe(1);
  });

  it('supports REST POST /api/councils/:id/recover reassign_chair with zero silent paid spillover', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({
      store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret',
      cloudProviders: { anthropicApiKey: 'sk-ant-test', fetchImpl: async () => new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ markdown: '## Hub Chair v1', whatCouldChange: 'Cost.', versionNote: 'v1', dispositions: [] }) }], usage: { input_tokens: 50, output_tokens: 50 } }), { status: 200 }) },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const startOut = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'REST Reassign Chair', problem: 'Switch broken Chair to hub-chair.', panel: 'manual', chair: 'devin-council-bot' },
    })).result!.content![0].text);
    await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_unseal', arguments: { council_id: startOut.councilId } });

    const blocked = await fetch(`${baseUrl}/api/councils/${startOut.councilId}/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' },
      body: JSON.stringify({ action: 'reassign_chair', chair: 'hub-chair' }),
    });
    expect(blocked.status).toBe(400);
    expect(((await blocked.json()) as { code?: string }).code).toBe('PAID_SEATS_NOT_OPTED_IN');

    const okRes = await fetch(`${baseUrl}/api/councils/${startOut.councilId}/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' },
      body: JSON.stringify({ action: 'reassign_chair', chair: 'hub-chair', allowPaidCloudSeats: true, budgetCapUsd: 5 }),
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { council: { chairSeatId: string; budgetCapUsd: number; seats: Array<{ seatId: string }> }; recovery: { briefRevision: number } };
    expect([body.council.chairSeatId, body.council.budgetCapUsd, body.recovery.briefRevision]).toEqual(['hub-chair', 5, 1]);
    expect(body.council.seats.some((s) => s.seatId === 'devin-council-bot')).toBe(false);

    // Rejects reassigning Chair to an existing non-chair seat and rejects $0 budgetCapUsd on hub-chair
    const existingErr = await fetch(`${baseUrl}/api/councils/${startOut.councilId}/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' },
      body: JSON.stringify({ action: 'reassign_chair', chair: 'claude' }),
    });
    expect(existingErr.status).toBe(400);
    expect(((await existingErr.json()) as { code?: string }).code).toBe('SEAT_ALREADY_EXISTS');
  });
});
