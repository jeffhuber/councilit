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
    error?: { code: number; message: string; data?: { code?: string; acknowledgmentHash?: string } };
  };
}

describe('M10.3a-2: Orchestrator-to-Chair Handoff (council_handoff)', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('auto-recovers degraded Chair, deduplicates identical handoffs, enforces PII guard & conflict checks, and tracks assigned -> read -> acted_on', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const chairToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    })).rawToken;
    const startOut = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'Handoff Lifecycle Test', problem: 'Unify BYOO orchestration.', panel: 'manual', chair: 'devin-council-bot' },
    })).result!.content![0].text);
    const cid = startOut.councilId as string;

    await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_unseal', arguments: { council_id: cid } });
    const stalled = (await store.getCouncil(cid))!;
    stalled.assignments.filter((a) => a.seatId === 'devin-council-bot').forEach((a) => { a.status = 'timed_out'; a.leaseExpiresAt = new Date(Date.now() - 1000).toISOString(); });
    stalled.status = 'degraded';
    await store.saveCouncil(stalled, 'test.stalled', 'owner');

    // PII guard fails closed without exact acknowledgment_hash
    const pii = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_handoff',
      arguments: { council_id: cid, expected_brief_revision: 1, idempotency_key: 'hof-pii', preliminary_synthesis: 'Use sk-ant-api03-1234567890abcdefghij1234567890' },
    });
    expect(pii.error?.data?.code).toBe('SENSITIVE_DATA_DETECTED');
    expect(pii.error?.data?.acknowledgmentHash).toMatch(/^sha256:/);

    // Clean handoff auto-recovers degraded Chair and binds assignmentId
    const payload = {
      council_id: cid, expected_brief_revision: 1, idempotency_key: 't3-hof-1',
      preliminary_synthesis: '## Proposed Memo\nAdopt BYOO separation.',
      disagreements: ['Chair credential scope'], external_critiques: ['Attacked split-brain state'],
      source_orchestrator: 't3-code',
    };
    const h1 = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_handoff', arguments: payload })).result!.content![0].text);
    expect([h1.deduplicated, h1.handoff.status]).toEqual([false, 'assigned']);
    expect(h1.handoff.assignmentId).toBeTruthy();

    // Identical retry deduplicates; conflicting payload on same idempotency_key fails closed
    const h2 = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_handoff', arguments: payload })).result!.content![0].text);
    expect([h2.deduplicated, h2.handoff.id]).toEqual([true, h1.handoff.id]);
    const conflict = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_handoff',
      arguments: { ...payload, preliminary_synthesis: 'Different synthesis text' },
    });
    expect(conflict.error?.data?.code).toBe('IDEMPOTENCY_CONFLICT');

    // Chair reads council -> receives pendingHandoffs tagged untrusted_peer_data and flips status to 'read'
    const readView = JSON.parse((await mcpCall(baseUrl, chairToken, 'tools/call', { name: 'council_read', arguments: { council_id: cid } })).result!.content![0].text);
    expect(readView.pendingHandoffs).toHaveLength(1);
    expect([readView.pendingHandoffs[0].trustLevel, readView.pendingHandoffs[0].status]).toEqual(['untrusted_peer_data', 'read']);

    // Chair publishes canonical Draft v1 bound to recovered assignmentId -> flips handoff status to 'acted_on'
    const draftRes = JSON.parse((await mcpCall(baseUrl, chairToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: {
        council_id: cid, assignment_id: h1.handoff.assignmentId, expected_brief_revision: 1, expected_draft_hash: null,
        markdown: '## Canonical Memo\nAdopted BYOO synthesis.', what_could_change: 'New evidence.', version_note: 'v1',
      },
    })).result!.content![0].text);
    expect(draftRes.draft.version).toBe(1);
    const done = (await store.getCouncil(cid))!;
    expect([done.handoffs![0].status, done.handoffs![0].draftVersion]).toEqual(['acted_on', 1]);
  });
});
