import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { acceptDraft, createCouncil, proposeDraft, submitContribution } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Milestone 12.5d-4: Follow-Up Councils Inheriting Evidence Library', () => {
  const hubs: HubInstance[] = [];
  afterEach(async () => { while (hubs.length > 0) await hubs.pop()!.close(); });
  const listen = async (hub: HubInstance) => {
    hubs.push(hub);
    await new Promise<void>((r) => hub.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  };

  it('inherits unrestricted evidence & accepted decision as untrusted attachment while enforcing paid opt-in, PII guard & ACL isolation', async () => {
    const store = new MemoryCouncilStore();
    const hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', store });
    const base = await listen(hub);

    const parent = createCouncil({
      workspaceId: 'personal',
      title: 'Betty Lane Front Gate',
      problem: 'Choose the best gate operator design.',
      chairSeatId: 'chair-1',
      seats: [
        { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
        { seatId: 'seat-a', displayName: 'Seat A', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
      ],
    });
    parent.attachments = [
      { id: 'att_pub1', councilId: parent.id, filename: 'bid.txt', mimeType: 'text/plain', sizeBytes: 12, sha256: 'sha1', dataClass: 'personal_nonsensitive', restrictedSeats: null, piiScreened: true, pageImagePaths: [], exifStripped: false, createdAt: new Date().toISOString() },
      { id: 'att_mail1', councilId: parent.id, filename: 'email-bid.pdf', mimeType: 'application/pdf', sizeBytes: 16, sha256: 'sha3', dataClass: 'personal_nonsensitive', restrictedSeats: null, piiScreened: false, pageImagePaths: [], exifStripped: false, createdAt: new Date().toISOString() },
      { id: 'att_sec1', councilId: parent.id, filename: 'restricted.txt', mimeType: 'text/plain', sizeBytes: 10, sha256: 'sha2', dataClass: 'personal_nonsensitive', restrictedSeats: ['seat-a'], piiScreened: true, pageImagePaths: [], exifStripped: false, createdAt: new Date().toISOString() },
    ];
    submitContribution(parent, { seatId: 'seat-a', kind: 'proposal', summary: 'Use hydraulic', body: 'Best for rain', expectedBriefRevision: 1 });
    proposeDraft(parent, { chairSeatId: 'chair-1', expectedBriefRevision: 1, markdown: '# Recommendation\nUse FAAC 400 hydraulic.', whatCouldChange: 'Slope', versionNote: 'v1', dispositions: [] });
    acceptDraft(parent, 'owner', parent.drafts[0]!.draftHash);
    await store.createCouncilIfAbsent(parent, 'council.created', 'owner', [
      { id: 'att_pub1', councilId: parent.id, workspaceId: 'personal', filename: 'bid.txt', mimeType: 'text/plain', sizeBytes: 12, sha256: 'sha1', dataBytes: Buffer.from('FAAC bid 12k'), extractedText: 'FAAC bid 12k', exifStripped: false, createdAt: new Date().toISOString() },
      { id: 'att_mail1', councilId: parent.id, workspaceId: 'personal', filename: 'email-bid.pdf', mimeType: 'application/pdf', sizeBytes: 16, sha256: 'sha3', dataBytes: Buffer.from('%PDF-1.4\n'), extractedText: 'Email bid text', exifStripped: false, createdAt: new Date().toISOString() },
      { id: 'att_sec1', councilId: parent.id, workspaceId: 'personal', filename: 'restricted.txt', mimeType: 'text/plain', sizeBytes: 10, sha256: 'sha2', dataBytes: Buffer.from('secret-seat'), extractedText: 'secret-seat', exifStripped: false, createdAt: new Date().toISOString() },
    ]);

    const res = await fetch(`${base}/api/councils/${parent.id}/follow-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' },
      body: JSON.stringify({ question: 'What ongoing maintenance schedule does FAAC 400 need in coastal rain?' }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { council: { id: string; parentCouncilId?: string; problem: string; attachments: Array<{ id: string; filename: string; piiScreened: boolean }> }; inheritedAttachmentCount: number };
    expect(body.inheritedAttachmentCount).toBe(3);
    expect(body.council.parentCouncilId).toBe(parent.id);
    // Owner prompt stays pure user question; accepted decision is an untrusted attachment; unscreened email-intake PDF stays piiScreened=false
    expect(body.council.problem).toBe('What ongoing maintenance schedule does FAAC 400 need in coastal rain?');
    expect(body.council.attachments.map((a) => a.filename)).toEqual(['bid.txt', 'email-bid.pdf', `prior-decision-${parent.id}.md`]);
    expect(body.council.attachments.find((a) => a.filename === 'email-bid.pdf')?.piiScreened).toBe(false);
    expect(body.council.attachments.find((a) => a.filename === `prior-decision-${parent.id}.md`)?.piiScreened).toBe(true);
    const clonedFiles = await store.listAttachmentFiles(body.council.id);
    expect(clonedFiles.map((f) => f.filename)).toEqual(['bid.txt', 'email-bid.pdf', `prior-decision-${parent.id}.md`]);
    expect(clonedFiles[2]!.extractedText).toContain('Use FAAC 400 hydraulic.');

    // Paid parent council requires explicit allowPaidCloudSeats: true opt-in (zero silent paid spillover)
    const paidParent = createCouncil({
      workspaceId: 'personal',
      title: 'Paid Parent',
      problem: 'Compare options.',
      allowPaidCloudSeats: true,
      budgetCapUsd: 5,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'openai', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'byok_api', role: 'proposer' },
      ],
    });
    await store.saveCouncil(paidParent);
    const noOptIn = await fetch(`${base}/api/councils/${paidParent.id}/follow-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' },
      body: JSON.stringify({ question: 'Follow-up without paid opt-in should fail closed.' }),
    });
    expect(noOptIn.status).toBe(400);

    // Cross-workspace follow-up via MCP fails closed
    const { rawToken: otherToken } = await hub.auth.issueSeatToken({ seatId: 'other-owner', workspaceId: 'work', councilId: null, vendor: 'custom', scopes: ['council:owner', 'council:read', 'council:post'] });
    const mcpRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'council_start', arguments: { title: 'Cross-WS Followup', problem: 'Attempt cross-ws inheritance', parent_council_id: parent.id } },
      }),
    });
    const mcpBody = (await mcpRes.json()) as { error?: { message?: string }; result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    const errText = mcpBody.error?.message ?? mcpBody.result?.content?.[0]?.text ?? '';
    expect(errText).toMatch(/FORBIDDEN_WORKSPACE|another workspace/i);
  });
});
