import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeBlindRound, proposeDraft, submitContribution } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';

// Minimal valid 1x1 transparent PNG
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const FAKE_PDF_B64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8').toString('base64');

describe('MCP Multimodal Attachments & Critique Verification', () => {
  let hub: HubInstance;
  let baseUrl: string;
  const ownerKey = 'mcp-attach-owner-secret';

  const rpc = async (method: string, params: Record<string, unknown> = {}, bearer = ownerKey) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await res.json()) as { result?: { content?: Array<{ text: string }> }; error?: { code: number; message: string; data?: { code?: string; acknowledgmentHash?: string } } };
  };

  beforeAll(async () => {
    hub = createHubApp({
      ownerAdminKey: ownerKey,
      publicBaseUrl: 'http://127.0.0.1:0',
      pdfExtractImpl: async () => 'Gate opening width: 12 feet, cedar posts.',
    });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => { await hub.close(); });

  it('ingests photo/PDF attachments with fail-closed PII scanning on MCP council_start and verifies vendor critique coverage without leaking peer identities', async () => {
    // Reject PII inside attachment text unless exact acknowledgment_hash is supplied (boolean acknowledge_sensitive_data alone must not bypass)
    const piiArgs = {
      title: 'Gate Quote Check',
      problem: 'Evaluate contractor quote attachment.',
      panel: 'manual',
      attachments: [{
        filename: 'notes.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from('API key sk-proj-abc123456789012345678901234567890', 'utf8').toString('base64'),
      }],
    };
    const piiCall = await rpc('tools/call', { name: 'council_start', arguments: { ...piiArgs, acknowledge_sensitive_data: true } });
    expect(piiCall.error?.data?.code).toBe('SENSITIVE_DATA_DETECTED');
    expect(piiCall.error?.data?.acknowledgmentHash).toMatch(/^sha256:/);
    const piiOverride = await rpc('tools/call', {
      name: 'council_start',
      arguments: { ...piiArgs, id: 'CI-MCP-PII-ACK', acknowledgment_hash: piiCall.error!.data!.acknowledgmentHash },
    });
    expect(piiOverride.error).toBeUndefined();

    // Accept PNG photo + PDF spec cleanly
    const start = await rpc('tools/call', {
      name: 'council_start',
      arguments: {
        id: 'CI-MCP-ATTACH-1',
        title: 'Betty Ln Front Gate Design',
        problem: 'Rank the best repair and redesign options for the front gate.',
        deliberationDepth: 'thorough',
        seats: [
          { seatId: 'hub-chair', displayName: 'Chair', vendor: 'anthropic', vendorVerified: true, modelId: 'claude-sonnet-4-6', wakeMode: 'manual', role: 'chair' },
          { seatId: 'seat-a', displayName: 'Claude', vendor: 'anthropic', vendorVerified: true, modelId: 'claude-sonnet-4-6', wakeMode: 'manual', role: 'proposer' },
          { seatId: 'seat-b', displayName: 'OpenAI', vendor: 'openai', vendorVerified: true, modelId: 'gpt-4.1-mini', wakeMode: 'manual', role: 'proposer' },
        ],
        chairSeatId: 'hub-chair',
        attachments: [
          { filename: 'gate-photo.png', mimeType: 'image/png', contentBase64: TINY_PNG_B64 },
          { filename: 'site-spec.pdf', mimeType: 'application/pdf', contentBase64: FAKE_PDF_B64 },
        ],
      },
    });
    expect(start.error).toBeUndefined();
    const startJson = JSON.parse(start.result!.content![0].text) as { councilId: string; attachmentsCount: number };
    expect(startJson).toMatchObject({ councilId: 'CI-MCP-ATTACH-1', attachmentsCount: 2 });

    const files = await hub.store.listAttachmentFiles('CI-MCP-ATTACH-1');
    expect(files.map((f) => f.filename)).toEqual(['gate-photo.png', 'site-spec.pdf']);
    expect(files[1].extractedText).toContain('12 feet');

    // During Blind Round 1, critic identities remain masked and allParticipatingVendorsCritiqued is false
    const read1 = JSON.parse((await rpc('tools/call', { name: 'council_read', arguments: { council_id: 'CI-MCP-ATTACH-1' } })).result!.content![0].text) as {
      completion: { critiqueVerification: { required: boolean; requiredCount: number; completedCount: number; requiredCritics: string[]; completedCritics: string[]; missingCritics: string[]; allParticipatingVendorsCritiqued: boolean; resolvedBlockingFindings: number; openBlockingFindings: number } };
    };
    expect(read1.completion.critiqueVerification).toMatchObject({
      required: true,
      requiredCount: 2,
      completedCount: 0,
      requiredCritics: [],
      completedCritics: [],
      missingCritics: [],
      allParticipatingVendorsCritiqued: false,
      resolvedBlockingFindings: 0,
      openBlockingFindings: 0,
    });

    const live = (await hub.store.getCouncil('CI-MCP-ATTACH-1'))!;
    submitContribution(live, { seatId: 'seat-a', expectedBriefRevision: 1, kind: 'proposal', summary: 'Steel frame', body: 'Option A' });
    submitContribution(live, { seatId: 'seat-b', expectedBriefRevision: 1, kind: 'proposal', summary: 'Aluminum slide', body: 'Option B' });
    if (live.status === 'round1_blind') closeBlindRound(live);
    const v1 = proposeDraft(live, { chairSeatId: 'hub-chair', expectedBriefRevision: 1, markdown: '# Draft v1', whatCouldChange: 'Slope measurement', versionNote: 'v1', openCritiqueRound: true });
    submitContribution(live, {
      seatId: 'seat-a', expectedBriefRevision: 1, expectedDraftHash: v1.draftHash, kind: 'critique', summary: 'Missing drainage check', body: 'Check frost heave',
      findings: [{ severity: 'P1', summary: 'Frost heave footing depth', evidence: 'Clay soil', proposedFix: 'Use 36-inch concrete footings' }],
    });
    await hub.store.saveCouncil(live);

    // Non-owner reviewer seat MUST NOT see peer critic identities during critiquing
    const seatBToken = await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: 'CI-MCP-ATTACH-1', seatId: 'seat-b', vendor: 'openai', modelId: 'gpt-4.1-mini',
      scopes: ['council:read', 'council:post', 'council:vendor_verified'],
    });
    const peerRead = JSON.parse((await rpc('tools/call', { name: 'council_read', arguments: { council_id: 'CI-MCP-ATTACH-1' } }, seatBToken.rawToken)).result!.content![0].text) as {
      completion: { critiqueVerification: { requiredCount: number; completedCount: number; completedCritics: string[]; missingCritics: string[]; verifiedCriticVendors: string[] } };
    };
    expect(peerRead.completion.critiqueVerification).toMatchObject({
      requiredCount: 2,
      completedCount: 1,
      completedCritics: [],
      missingCritics: [],
      verifiedCriticVendors: [],
    });

    // Owner sees full critique breakdown during partial Round 2
    const readPartial = JSON.parse((await rpc('tools/call', { name: 'council_read', arguments: { council_id: 'CI-MCP-ATTACH-1' } })).result!.content![0].text) as {
      completion: { critiqueVerification: { completedCritics: string[]; missingCritics: string[]; verifiedCriticVendors: string[]; allParticipatingVendorsCritiqued: boolean; openBlockingFindings: number } };
    };
    expect(readPartial.completion.critiqueVerification).toMatchObject({
      completedCritics: ['seat-a'],
      missingCritics: ['seat-b'],
      verifiedCriticVendors: ['anthropic'],
      allParticipatingVendorsCritiqued: false,
      openBlockingFindings: 1,
    });

    submitContribution(live, {
      seatId: 'seat-b', expectedBriefRevision: 1, expectedDraftHash: v1.draftHash, kind: 'critique', summary: 'Endorse with footing fix', body: 'LGTM once footings addressed', signOff: true,
    });
    const openP1 = live.findings.find((f) => f.severity === 'P1')!;
    proposeDraft(live, {
      chairSeatId: 'hub-chair', expectedBriefRevision: 1, expectedDraftHash: v1.draftHash, markdown: '# Draft v2\nIncludes 36-inch concrete footings.',
      whatCouldChange: 'Survey pins', versionNote: 'v2',
      dispositions: [{ findingId: openP1.id, decision: 'accepted', reason: 'Added 36-inch concrete footings to Option 1.' }],
    });
    await hub.store.saveCouncil(live);

    const readDone = JSON.parse((await rpc('tools/call', { name: 'council_read', arguments: { council_id: 'CI-MCP-ATTACH-1' } })).result!.content![0].text) as {
      completion: { phase: string; critiqueVerification: { requiredCount: number; completedCount: number; completedCritics: string[]; missingCritics: string[]; verifiedCriticVendors: string[]; allParticipatingVendorsCritiqued: boolean; resolvedBlockingFindings: number; openBlockingFindings: number } };
    };
    expect(readDone.completion.phase).toBe('ready_to_accept');
    expect(readDone.completion.critiqueVerification).toMatchObject({
      required: true,
      requiredCount: 2,
      completedCount: 2,
      completedCritics: ['seat-a', 'seat-b'],
      missingCritics: [],
      verifiedCriticVendors: ['anthropic', 'openai'],
      allParticipatingVendorsCritiqued: true,
      resolvedBlockingFindings: 1,
      openBlockingFindings: 0,
    });

    // Unverified critic seats must NOT produce allParticipatingVendorsCritiqued=true even when completed
    await rpc('tools/call', {
      name: 'council_start',
      arguments: {
        id: 'CI-MCP-UNVERIFIED-CRITIC',
        title: 'Unverified Critic Guard',
        problem: 'Ensure unverified critics do not attest full vendor coverage.',
        deliberationDepth: 'thorough',
        seats: [
          { seatId: 'hub-chair', displayName: 'Chair', vendor: 'anthropic', vendorVerified: true, modelId: 'claude-sonnet-4-6', wakeMode: 'manual', role: 'chair' },
          { seatId: 'seat-v', displayName: 'Claude', vendor: 'anthropic', vendorVerified: true, modelId: 'claude-sonnet-4-6', wakeMode: 'manual', role: 'proposer' },
          { seatId: 'seat-u', displayName: 'Unverified Custom', vendor: 'custom', vendorVerified: false, modelId: 'custom-bot', wakeMode: 'manual', role: 'proposer' },
        ],
        chairSeatId: 'hub-chair',
      },
    });
    const unv = (await hub.store.getCouncil('CI-MCP-UNVERIFIED-CRITIC'))!;
    submitContribution(unv, { seatId: 'seat-v', expectedBriefRevision: 1, kind: 'proposal', summary: 'A', body: 'A' });
    submitContribution(unv, { seatId: 'seat-u', expectedBriefRevision: 1, kind: 'proposal', summary: 'B', body: 'B' });
    if (unv.status === 'round1_blind') closeBlindRound(unv);
    const uv1 = proposeDraft(unv, { chairSeatId: 'hub-chair', expectedBriefRevision: 1, markdown: '# v1', whatCouldChange: 'x', versionNote: 'v1', openCritiqueRound: true });
    submitContribution(unv, { seatId: 'seat-v', expectedBriefRevision: 1, expectedDraftHash: uv1.draftHash, kind: 'sign_off', summary: 'ok', body: 'ok', signOff: true });
    submitContribution(unv, { seatId: 'seat-u', expectedBriefRevision: 1, expectedDraftHash: uv1.draftHash, kind: 'sign_off', summary: 'ok', body: 'ok', signOff: true });
    await hub.store.saveCouncil(unv);
    const readUnv = JSON.parse((await rpc('tools/call', { name: 'council_read', arguments: { council_id: 'CI-MCP-UNVERIFIED-CRITIC' } })).result!.content![0].text) as {
      completion: { critiqueVerification: { completedCount: number; missingCritics: string[]; allParticipatingVendorsCritiqued: boolean } };
    };
    expect(readUnv.completion.critiqueVerification).toMatchObject({
      completedCount: 2,
      missingCritics: [],
      allParticipatingVendorsCritiqued: false,
    });
  });
});
