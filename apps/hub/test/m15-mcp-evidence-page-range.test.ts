import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

async function callMcp(base: string, token: string, method: string, params: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await res.json()) as {
    result?: { content?: Array<{ text: string }>; tools?: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; additionalProperties?: boolean } }> };
    error?: { message: string; data?: Record<string, unknown> };
  };
}

describe('Milestone 15 (M15.1 + M15.3b): Extracted council_evidence & page_range reads', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  async function setupCouncil() {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', store });
    await new Promise<void>((r) => hub!.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const council = createCouncil({
      workspaceId: 'personal',
      title: 'Evidence Page Range Test',
      problem: 'Inspect selective pages of a multi-page architectural PDF.',
      chairSeatId: 'chair-1',
      seats: [
        { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
        { seatId: 'seat-a', displayName: 'Seat A', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
        { seatId: 'seat-b', displayName: 'Seat B', vendor: 'google', wakeMode: 'manual', role: 'proposer' },
      ],
    });
    const now = new Date().toISOString();
    const pdfText = '[Page 1]\nCover sheet\n\n[Page 2]\nFoundation specs 4200 PSI\n\n[Page 3]\nDrainage slope 2 percent\n\n[Page 4]\nAppendix';
    const partialText = '[Page 1]\nIntro\n\n[Page 2]\nBody A\n\n[Page 3]\nBody B';
    council.attachments = [
      { id: 'att_pdf4', councilId: council.id, filename: 'plans.pdf', mimeType: 'application/pdf', sizeBytes: 128, sha256: 'sha_pdf4', dataClass: 'personal_nonsensitive', restrictedSeats: null, tier: 'required', evidenceStatus: 'ready', pageCount: 4, extractedChars: pdfText.length, pageImagePaths: [], exifStripped: false, createdAt: now },
      { id: 'att_partial', councilId: council.id, filename: 'truncated.pdf', mimeType: 'application/pdf', sizeBytes: 96, sha256: 'sha_part', dataClass: 'personal_nonsensitive', restrictedSeats: null, tier: 'supporting', evidenceStatus: 'truncated', pageCount: 4, extractedChars: partialText.length, pageImagePaths: [], exifStripped: false, createdAt: now },
      { id: 'att_secret', councilId: council.id, filename: 'private.pdf', mimeType: 'application/pdf', sizeBytes: 64, sha256: 'sha_sec', dataClass: 'personal_nonsensitive', restrictedSeats: ['seat-a'], tier: 'required', evidenceStatus: 'ready', pageCount: 4, extractedChars: pdfText.length, pageImagePaths: [], exifStripped: false, createdAt: now },
    ];
    await store.createCouncilIfAbsent(council, 'council.created', 'owner', [
      { id: 'att_pdf4', councilId: council.id, workspaceId: 'personal', filename: 'plans.pdf', mimeType: 'application/pdf', sizeBytes: 128, sha256: 'sha_pdf4', dataBytes: Buffer.from('%PDF-1.4\n'), extractedText: pdfText, exifStripped: false, createdAt: now },
      { id: 'att_partial', councilId: council.id, workspaceId: 'personal', filename: 'truncated.pdf', mimeType: 'application/pdf', sizeBytes: 96, sha256: 'sha_part', dataBytes: Buffer.from('%PDF-1.4\n'), extractedText: partialText, exifStripped: false, createdAt: now },
      { id: 'att_secret', councilId: council.id, workspaceId: 'personal', filename: 'private.pdf', mimeType: 'application/pdf', sizeBytes: 64, sha256: 'sha_sec', dataBytes: Buffer.from('%PDF-1.4\n'), extractedText: pdfText, exifStripped: false, createdAt: now },
    ]);
    return { base, council, hub };
  }

  it('returns only requested page_range with untrusted_attachment_data framing and offset/limit slicing', async () => {
    const { base, council } = await setupCouncil();
    const readTool = (args: Record<string, unknown>) =>
      callMcp(base, 'owner-secret', 'tools/call', { name: 'council_evidence', arguments: { council_id: council.id, action: 'read', ...args } });

    const toolsRes = await callMcp(base, 'owner-secret', 'tools/list', {});
    const evTool = toolsRes.result!.tools!.find((t) => t.name === 'council_evidence');
    expect(evTool?.inputSchema.properties).toHaveProperty('page_range');
    expect(evTool?.inputSchema.additionalProperties).toBe(false);

    const res = await readTool({ attachment_id: 'att_pdf4', page_range: '2-3' });
    const parsed = JSON.parse(res.result!.content![0]!.text);
    expect(parsed).toMatchObject({
      councilId: council.id,
      trustLevel: 'untrusted_attachment_data',
      pageRange: '2-3',
      pages: [2, 3],
      matchedPages: [2, 3],
      missingPages: [],
      offset: 0,
      hasMore: false,
    });
    expect(parsed.text).toContain('[Page 2]\nFoundation specs 4200 PSI');
    expect(parsed.text).toContain('[Page 3]\nDrainage slope 2 percent');
    expect(parsed.text).not.toContain('Cover sheet');
    expect(parsed.text).not.toContain('Appendix');

    const sliced = JSON.parse((await readTool({ attachment_id: 'att_pdf4', page_range: '2-3', offset: 9, limit: 16 })).result!.content![0]!.text);
    expect(sliced).toMatchObject({ text: 'Foundation specs', offset: 9, limit: 16, hasMore: true, totalChars: parsed.text.length, matchedPages: [2, 3] });

    const partial = JSON.parse((await readTool({ attachment_id: 'att_partial', page_range: '2-4' })).result!.content![0]!.text);
    expect(partial).toMatchObject({ pages: [2, 3, 4], matchedPages: [2, 3], missingPages: [4], trustLevel: 'untrusted_attachment_data' });

    const plain = JSON.parse((await readTool({ attachment_id: 'att_pdf4', offset: 0, limit: 20 })).result!.content![0]!.text);
    expect(plain.pageRange).toBeUndefined();
    expect(plain.text).toContain('[Page 1]\nCover sheet');
    expect(plain.hasMore).toBe(true);
  });

  it('fails closed with INVALID_INPUT on out-of-bounds, reversed, malformed, empty, or non-string page_range', async () => {
    const { base, council } = await setupCouncil();
    for (const bad of ['99', '5-2', 'abc', '   ', '', 123, null]) {
      const res = await callMcp(base, 'owner-secret', 'tools/call', {
        name: 'council_evidence',
        arguments: { council_id: council.id, action: 'read', attachment_id: 'att_pdf4', page_range: bad },
      });
      expect(res.error?.data?.code, `expected INVALID_INPUT for page_range=${JSON.stringify(bad)}`).toBe('INVALID_INPUT');
    }
  });

  it('enforces FORBIDDEN_ATTACHMENT before page_range validation for unauthorized seats and unseated observers', async () => {
    const { base, council, hub: h } = await setupCouncil();
    const seatATok = (await h.auth.issueSeatToken({ workspaceId: 'personal', councilId: council.id, seatId: 'seat-a', vendor: 'openai', modelId: 'gpt', scopes: ['council:read'] })).rawToken;
    const seatBTok = (await h.auth.issueSeatToken({ workspaceId: 'personal', councilId: council.id, seatId: 'seat-b', vendor: 'google', modelId: 'gemini', scopes: ['council:read'] })).rawToken;
    const observerTok = (await h.auth.issueSeatToken({ workspaceId: 'personal', councilId: null, seatId: 'observer-1', vendor: 'custom', modelId: 'obs', scopes: ['council:read', 'council:owner'] })).rawToken;

    for (const token of [seatBTok, observerTok]) {
      for (const page_range of ['2-3', '99']) {
        const denied = await callMcp(base, token, 'tools/call', {
          name: 'council_evidence',
          arguments: { council_id: council.id, action: 'read', attachment_id: 'att_secret', page_range },
        });
        expect(denied.error?.data?.code).toBe('FORBIDDEN_ATTACHMENT');
      }
    }

    const allowed = await callMcp(base, seatATok, 'tools/call', {
      name: 'council_evidence',
      arguments: { council_id: council.id, action: 'read', attachment_id: 'att_secret', page_range: '2-3' },
    });
    expect(JSON.parse(allowed.result!.content![0]!.text)).toMatchObject({ trustLevel: 'untrusted_attachment_data', matchedPages: [2, 3] });
  });
});
