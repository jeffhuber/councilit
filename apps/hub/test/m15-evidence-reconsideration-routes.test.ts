import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil, proposeDraft, submitContribution } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

const OWNER_HEADERS = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };
const b64 = (s: string) => Buffer.from(s).toString('base64');

async function postJson(url: string, body: unknown, headers: Record<string, string> = OWNER_HEADERS) {
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function callMcp(base: string, token: string, method: string, params: Record<string, unknown>) {
  const { body } = await postJson(`${base}/mcp`, { jsonrpc: '2.0', id: 1, method, params }, { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
  return body as {
    result?: {
      content?: Array<{ text: string }>;
      tools?: Array<{ name: string; inputSchema: { properties: Record<string, { enum?: string[] }>; additionalProperties?: boolean } }>;
    };
    error?: { code: number; message: string; data?: Record<string, unknown> };
  };
}

describe('Milestone 15 (M15.3d): Evidence reconsideration REST + MCP routes', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  async function setupHub(opts?: { unsealed?: boolean; gateOutcomeHint?: 'needs_evidence' }) {
    const store = new MemoryCouncilStore();
    hub = createHubApp({
      publicBaseUrl: 'http://127.0.0.1:0',
      ownerAdminKey: 'owner-secret',
      store,
      googleAuth: { sessionSecret: 'test-session-secret', userWorkspaces: { 'family@example.com': ['family'] } },
    });
    await new Promise<void>((r) => hub!.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const council = createCouncil({
      workspaceId: 'personal', title: 'Gate Reconsideration Test', problem: 'Compare two engineering proposals.',
      chairSeatId: 'chair-1',
      seats: [
        { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
        { seatId: 'seat-a', displayName: 'Seat A', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
        { seatId: 'seat-b', displayName: 'Seat B', vendor: 'google', wakeMode: 'manual', role: 'proposer' },
      ],
    });
    const now = new Date().toISOString();
    council.attachments = [{
      id: 'att_existing', councilId: council.id, filename: 'baseline.txt', mimeType: 'text/plain',
      sizeBytes: 16, sha256: 'sha_existing', dataClass: 'personal_nonsensitive', restrictedSeats: null,
      tier: 'required', evidenceStatus: 'ready', pageImagePaths: [], exifStripped: false, createdAt: now,
    }];
    council.evidenceRevision = 1;
    if (opts?.unsealed) {
      submitContribution(council, { seatId: 'seat-a', expectedBriefRevision: 1, kind: 'proposal', summary: 'P1', body: 'Proposal A.' });
      submitContribution(council, { seatId: 'seat-b', expectedBriefRevision: 1, kind: 'proposal', summary: 'P2', body: 'Proposal B.' });
      proposeDraft(council, {
        chairSeatId: 'chair-1', expectedBriefRevision: 1, markdown: '# Draft v1',
        whatCouldChange: 'Updated invoice.', versionNote: 'v1', gateOutcomeHint: opts.gateOutcomeHint ?? 'needs_evidence',
      });
    }
    await store.createCouncilIfAbsent(council, 'council.created', 'owner', [{
      id: 'att_existing', councilId: council.id, workspaceId: 'personal', filename: 'baseline.txt', mimeType: 'text/plain',
      sizeBytes: 16, sha256: 'sha_existing', dataBytes: Buffer.from('Baseline details'), extractedText: 'Baseline details',
      exifStripped: false, createdAt: now,
    }]);
    return { base, council, hub };
  }

  it('REST POST /evidence/reconsider & /evidence?reconsider wake seats, enforce ACL 403 and PII 422', async () => {
    const { base, council, hub: h } = await setupHub({ unsealed: true, gateOutcomeHint: 'needs_evidence' });
    expect(council.status).toBe('needs_evidence');

    // Unauthorized workspace member gets 403 BEFORE PII check or mutation
    await h.store.saveUserSession({
      id: 'sess-family', email: 'family@example.com', name: 'Family User', picture: null,
      allowedWorkspaces: ['family'], isAdmin: false, authMethod: 'google',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: new Date().toISOString(),
    });
    const familySig = createHmac('sha256', 'test-session-secret').update('sess-family').digest('base64url');
    const forbidden = await postJson(
      `${base}/api/councils/${council.id}/evidence/reconsider`,
      { attachmentIds: ['att_existing'], note: 'ghp_1234567890abcdefghij1234567890' },
      { 'Content-Type': 'application/json', Cookie: `ci_session=sess-family.${familySig}`, Origin: base },
    );
    expect(forbidden.status).toBe(403);

    // Unacknowledged PII in note fails closed with 422 (boolean acknowledgeSensitiveData alone cannot bypass hash-bound ack)
    const piiNote = 'Check token ghp_1234567890abcdefghij1234567890';
    const pii = await postJson(`${base}/api/councils/${council.id}/evidence/reconsider`, {
      attachmentIds: ['att_existing'], note: piiNote, acknowledgeSensitiveData: true,
    });
    expect(pii.status).toBe(422);
    expect(pii.body.error).toBe('sensitive_data_detected');
    const restAckHash = String(pii.body.acknowledgmentHash ?? '');
    expect(restAckHash).toMatch(/^sha256:/);

    // Succeeds on needs_evidence with exact acknowledgmentHash + targeted seatIds and wakes seats
    const ok = await postJson(`${base}/api/councils/${council.id}/evidence/reconsider`, {
      attachmentIds: ['att_existing'], seatIds: ['seat-a'], note: piiNote, acknowledgmentHash: restAckHash,
    });
    expect(ok.status).toBe(200);
    expect((ok.body.council as { status: string }).status).toBe('critiquing');
    expect(ok.body.reconsideration).toMatchObject({ status: 'critiquing', reawakenedSeats: ['seat-a'], evidenceRevision: 2, mode: 'critiquing' });
    expect((ok.body.wakeResults as Array<{ seatId: string }>).map((w) => w.seatId)).toEqual(['seat-a']);

    // Combined POST /evidence with reconsider: true atomically uploads and triggers reconsideration
    const combo = await postJson(`${base}/api/councils/${council.id}/evidence`, {
      attachments: [{ filename: 'addendum.txt', mimeType: 'text/plain', contentBase64: b64('Addendum invoice $4,200') }],
      reconsider: true, seatIds: ['seat-b'], note: 'Inspect addendum.',
    });
    expect(combo.status).toBe(201);
    expect(combo.body.added).toHaveLength(1);
    expect(combo.body.reconsideration).toMatchObject({ reawakenedSeats: ['seat-b'], evidenceRevision: 3, mode: 'critiquing' });
    expect((combo.body.wakeResults as Array<{ seatId: string }>).map((w) => w.seatId)).toEqual(['seat-b']);
  });

  it('REST rejects round1_blind with 409 (both /evidence/reconsider and atomic /evidence?reconsider=true)', async () => {
    const { base, council, hub: h } = await setupHub({ unsealed: false });
    expect(council.status).toBe('round1_blind');
    expect((await postJson(`${base}/api/councils/${council.id}/evidence/reconsider`, { attachmentIds: ['att_existing'] })).status).toBe(409);

    const comboFail = await postJson(`${base}/api/councils/${council.id}/evidence`, {
      attachments: [{ filename: 'orphan.txt', mimeType: 'text/plain', contentBase64: b64('Should not persist') }],
      reconsider: true,
    });
    expect(comboFail.status).toBe(409);
    expect((await h.store.getCouncil(council.id))?.attachments.map((a) => a.id)).toEqual(['att_existing']);
  });

  it('MCP council_evidence(action="reconsider" & add+trigger_reconsideration) enforces schema, owner ACL, PII gate, and state', async () => {
    const { base, council, hub: h } = await setupHub({ unsealed: true, gateOutcomeHint: 'needs_evidence' });
    const mcpEv = (token: string, args: Record<string, unknown>) =>
      callMcp(base, token, 'tools/call', { name: 'council_evidence', arguments: { council_id: council.id, ...args } });

    const toolsRes = await callMcp(base, 'owner-secret', 'tools/list', {});
    const evTool = toolsRes.result!.tools!.find((t) => t.name === 'council_evidence');
    expect(evTool?.inputSchema.properties.action?.enum).toContain('reconsider');
    expect(evTool?.inputSchema.properties).toHaveProperty('attachment_ids');
    expect(evTool?.inputSchema.properties).toHaveProperty('trigger_reconsideration');
    expect(evTool?.inputSchema.additionalProperties).toBe(false);

    const seatTok = (await h.auth.issueSeatToken({
      workspaceId: 'personal', councilId: council.id, seatId: 'seat-a', vendor: 'openai', modelId: 'gpt', scopes: ['council:read', 'council:post'],
    })).rawToken;
    expect((await mcpEv(seatTok, { action: 'reconsider', attachment_ids: ['att_existing'] })).error?.data?.code).toBe('OWNER_ONLY');

    const piiNote = 'Inspect key ghp_1234567890abcdefghij1234567890';
    const pii = await mcpEv('owner-secret', { action: 'reconsider', attachment_ids: ['att_existing'], note: piiNote, seat_ids: ['seat-a'] });
    expect(pii.error?.data?.code).toBe('SENSITIVE_DATA_DETECTED');
    const ackHash = String(pii.error?.data?.acknowledgmentHash ?? '');
    expect(ackHash).toMatch(/^sha256:/);

    const ok = await mcpEv('owner-secret', { action: 'reconsider', attachment_ids: ['att_existing'], note: piiNote, seat_ids: ['seat-a'], acknowledgment_hash: ackHash });
    const parsed = JSON.parse(ok.result!.content![0]!.text);
    expect(parsed).toMatchObject({ councilId: council.id, status: 'critiquing', evidenceRevision: 2, reawakenedSeats: ['seat-a'], mode: 'critiquing' });
    expect(parsed.wakes.map((w: { seatId: string }) => w.seatId)).toEqual(['seat-a']);

    const addRecon = await mcpEv('owner-secret', {
      action: 'add',
      attachments: [{ filename: 'quote-v2.txt', mimeType: 'text/plain', contentBase64: b64('Updated quote $5,100') }],
      trigger_reconsideration: true, seat_ids: ['seat-b'], note: 'Verify quote v2.',
    });
    const addParsed = JSON.parse(addRecon.result!.content![0]!.text);
    expect(addParsed.addedCount).toBe(1);
    expect(addParsed.reconsideration).toMatchObject({ status: 'critiquing', evidenceRevision: 3, reawakenedSeats: ['seat-b'], mode: 'critiquing' });
    expect(addParsed.reconsideration.attachmentIds).toBeUndefined();
    expect(addParsed.wakes.map((w: { seatId: string }) => w.seatId)).toEqual(['seat-b']);
  });

  it('MCP council_evidence(action="reconsider") rejects round1_blind with INVALID_STATE', async () => {
    const { base, council } = await setupHub({ unsealed: false });
    const res = await callMcp(base, 'owner-secret', 'tools/call', {
      name: 'council_evidence', arguments: { council_id: council.id, action: 'reconsider', attachment_ids: ['att_existing'] },
    });
    expect(res.error?.data?.code).toBe('INVALID_STATE');
  });
});
