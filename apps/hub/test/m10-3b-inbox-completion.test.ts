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

describe('M10.3b: Portable Inbox, Completion Contract, CAS Steer, Idempotent Start & REST Diagnostics', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('supports idempotent council_start, CAS council_steer, portable council_inbox, completion contract, decisionRef, and REST diagnostics', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    // Legacy room-scoped token bound to CI-PILOT-SUV so blockerCode surfaces as TOKEN_ROOM_MISMATCH
    await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: 'CI-PILOT-SUV', seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    });

    // Idempotent council_start deduplicates identical key and rejects conflicting payload
    const startArgs = {
      title: 'Portable Inbox Test', problem: 'Verify BYOO continuity.', panel: 'manual',
      chair: 'devin-council-bot', idempotency_key: 'start-key-1', orchestrator: 't3-code',
    };
    const s1 = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_start', arguments: startArgs })).result!.content![0].text);
    const s2 = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_start', arguments: startArgs })).result!.content![0].text);
    expect([s1.deduplicated, s2.deduplicated, s2.councilId]).toEqual([false, true, s1.councilId]);
    const conflict = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start', arguments: { ...startArgs, title: 'Different Title' },
    });
    expect(conflict.error?.data?.code).toBe('IDEMPOTENCY_CONFLICT');
    const cid = s1.councilId as string;

    // CAS council_steer rejects stale expected_brief_revision and succeeds on matching rev
    const staleSteer = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_steer', arguments: { council_id: cid, message: 'Old steer', expected_brief_revision: 99 },
    });
    expect(staleSteer.error?.data?.code).toBe('STALE_BRIEF_REVISION');
    const okSteer = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_steer', arguments: { council_id: cid, message: 'Keep vendor-neutral', expected_brief_revision: 1 },
    })).result!.content![0].text);
    expect(okSteer.briefRevision).toBe(2);

    // Portable inbox & REST GET /api/councils/:id surface TOKEN_ROOM_MISMATCH + canonical warRoomUrl
    const inbox = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_inbox', arguments: { needs_attention_only: true },
    })).result!.content![0].text);
    expect(inbox.councils).toHaveLength(1);
    expect(inbox.councils[0]).toMatchObject({
      councilId: cid, blockerCode: 'TOKEN_ROOM_MISMATCH', needsOwnerAction: true,
      warRoomUrl: `https://councilit.ai/?council=${cid}`,
    });
    const restDetail = (await (await fetch(`${baseUrl}/api/councils/${cid}`, { headers: { Authorization: 'Bearer owner-secret' } })).json()) as { diagnostics: { blockerCode: string } };
    expect(restDetail.diagnostics.blockerCode).toBe('TOKEN_ROOM_MISMATCH');

    // Issue workspace Chair token, unseal, publish draft, accept -> council_read & council_accept return decisionRef
    const chairToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    })).rawToken;
    await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_unseal', arguments: { council_id: cid } });
    const draft = JSON.parse((await mcpCall(baseUrl, chairToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: { council_id: cid, expected_brief_revision: 2, expected_draft_hash: null, markdown: '## Final\nProceed.', what_could_change: 'None.', version_note: 'v1' },
    })).result!.content![0].text);
    const acc = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_accept', arguments: { council_id: cid, draft_hash: draft.draft.draftHash },
    })).result!.content![0].text);
    expect(acc.decisionRef).toMatchObject({ councilId: cid, draftHash: draft.draft.draftHash, scope: 'text_only_no_external_action' });

    const readOut = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_read', arguments: { council_id: cid } })).result!.content![0].text);
    expect([readOut.completion.terminal, readOut.completion.decisionRef.draftHash]).toEqual([true, draft.draft.draftHash]);
    expect(readOut.continuitySummary).toContain(cid);

    // Archived council is hidden from council_inbox by default and shown with include_archived=true
    const cObj = (await store.getCouncil(cid))!;
    cObj.archived = true;
    await store.saveCouncil(cObj, 'test.archive', 'owner');
    const inboxDefault = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_inbox', arguments: {} })).result!.content![0].text);
    expect(inboxDefault.councils).toHaveLength(0);
    const inboxAll = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_inbox', arguments: { include_archived: true } })).result!.content![0].text);
    expect(inboxAll.councils).toHaveLength(1);
  });
});
