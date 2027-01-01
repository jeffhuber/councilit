import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil, proposeDraft, submitContribution } from '@councilit/shared';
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

function makeReadySynthesizingCouncil(depth: 'quick' | 'thorough') {
  const c = createCouncil({
    title: 'Thorough Critique Gate Test',
    problem: 'Evaluate gate operator repair vs replacement.',
    deliberationDepth: depth,
    allowPaidCloudSeats: true,
    budgetCapUsd: 10,
    quorumCount: 2,
    chairSeatId: 'hub-chair',
    seats: [
      { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', vendorVerified: true, modelId: 'claude-opus-4-6', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
      { seatId: 'p1', displayName: 'OpenAI', vendor: 'openai', vendorVerified: true, modelId: 'gpt-5.4', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'p2', displayName: 'Gemini', vendor: 'google', vendorVerified: true, modelId: 'gemini-2.5-pro', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
    ],
  });
  for (const sid of ['p1', 'p2']) {
    const a = c.assignments.find((x) => x.seatId === sid && x.phase === 'round1_blind')!;
    submitContribution(c, { seatId: sid, assignmentId: a.id, expectedBriefRevision: 1, kind: 'proposal', summary: sid, body: 'Analysis.', vendorVerified: true });
  }
  return c;
}

describe('Thorough Round-2 critique enforcement and non-destructive open_critique recovery', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('opens mandatory Round-2 critique on thorough Draft v1 even when Chair emits gateOutcomeHint=needs_evidence, and honors it on Draft v2', () => {
    const thorough = makeReadySynthesizingCouncil('thorough');
    const chairAsgn = thorough.assignments.find((a) => a.seatId === 'hub-chair' && a.status === 'active')!;
    const v1 = proposeDraft(thorough, {
      chairSeatId: 'hub-chair',
      assignmentId: chairAsgn.id,
      expectedBriefRevision: 1,
      markdown: '## Draft v1 (conditional on inspection)',
      whatCouldChange: 'Motor oil leak.',
      versionNote: 'v1',
      gateOutcomeHint: 'needs_evidence',
      openCritiqueRound: true,
      chairVendorVerified: true,
    });
    expect(thorough.status).toBe('critiquing');
    expect(thorough.round).toBe(2);
    const critAsgns = thorough.assignments.filter((a) => a.phase === 'critiquing' && a.draftHash === v1.draftHash);
    expect(critAsgns).toHaveLength(2);

    // Round-2 critique raises a P1 finding -> must transition to 'revising' (NOT short-circuit to needs_evidence!)
    const p1Asgn = critAsgns.find((a) => a.seatId === 'p1')!;
    const p2Asgn = critAsgns.find((a) => a.seatId === 'p2')!;
    submitContribution(thorough, {
      seatId: 'p1', assignmentId: p1Asgn.id, expectedBriefRevision: 1, expectedDraftHash: v1.draftHash,
      kind: 'critique', summary: 'Check pit drainage', body: 'Drainage must be scoped.',
      findings: [{ severity: 'P1', summary: 'Missing pit drainage fix', evidence: 'Standing water in photo', proposedFix: 'Add French drain check', citedUrls: [] }],
      vendorVerified: true,
    });
    submitContribution(thorough, {
      seatId: 'p2', assignmentId: p2Asgn.id, expectedBriefRevision: 1, expectedDraftHash: v1.draftHash,
      kind: 'sign_off', summary: 'Concur', body: 'No extra P0/P1.', vendorVerified: true,
    });
    expect(thorough.status).toBe('revising');

    // Chair publishes Draft v2 disposing the P1 finding -> NOW gateOutcomeHint='needs_evidence' is honored
    const revAsgn = thorough.assignments.find((a) => a.seatId === 'hub-chair' && a.phase === 'revising' && a.status === 'active')!;
    proposeDraft(thorough, {
      chairSeatId: 'hub-chair', assignmentId: revAsgn.id, expectedBriefRevision: 1, expectedDraftHash: v1.draftHash,
      markdown: '## Draft v2 (with drainage + inspection)', whatCouldChange: 'Motor oil leak.', versionNote: 'v2',
      dispositions: [{ findingId: thorough.findings[0].id, decision: 'accepted', reason: 'Added pit drainage verification.' }],
      gateOutcomeHint: 'needs_evidence', openCritiqueRound: false, chairVendorVerified: true,
    });
    expect(thorough.status).toBe('needs_evidence');
    expect(thorough.findings[0].status).toBe('accepted');

    // Quick councils without openCritiqueRound still honor needs_evidence immediately
    const quick = makeReadySynthesizingCouncil('quick');
    const quickChair = quick.assignments.find((a) => a.seatId === 'hub-chair' && a.status === 'active')!;
    proposeDraft(quick, {
      chairSeatId: 'hub-chair',
      assignmentId: quickChair.id,
      expectedBriefRevision: 1,
      markdown: '## Quick Draft v1',
      whatCouldChange: 'Missing quote.',
      versionNote: 'v1',
      gateOutcomeHint: 'needs_evidence',
      openCritiqueRound: false,
      chairVendorVerified: true,
    });
    expect(quick.status).toBe('needs_evidence');
  });

  it('recovers a legacy thorough council stopped at Draft v1 needs_evidence via council_recover(open_critique) without re-running Chair', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const c = makeReadySynthesizingCouncil('thorough');
    const chairAsgn = c.assignments.find((a) => a.seatId === 'hub-chair' && a.status === 'active')!;
    const v1 = proposeDraft(c, {
      chairSeatId: 'hub-chair',
      assignmentId: chairAsgn.id,
      expectedBriefRevision: 1,
      markdown: '## Legacy Draft v1',
      whatCouldChange: 'Gate weight.',
      versionNote: 'v1',
      gateOutcomeHint: 'needs_evidence',
      openCritiqueRound: false,
      chairVendorVerified: true,
    });
    expect(c.status).toBe('needs_evidence');
    expect(c.round).toBe(1);
    await store.createCouncilIfAbsent(c, 'test.setup', 'owner');

    const rec = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_recover',
      arguments: { council_id: c.id, action: 'open_critique', expected_brief_revision: 1 },
    });
    expect(rec.error).toBeUndefined();
    const out = JSON.parse(rec.result!.content![0].text);
    expect(out.recovered).toBe(true);
    expect(out.councilStatus).toBe('critiquing');
    expect(out.round).toBe(2);
    expect(out.draftHash).toBe(v1.draftHash);
    expect(out.criticSeatIds).toEqual(['p1', 'p2']);

    // Re-running open_critique is rejected so critique spend cannot be duplicated
    const dup = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_recover',
      arguments: { council_id: c.id, action: 'open_critique', expected_brief_revision: 1 },
    });
    expect(dup.error?.data?.code).toBe('INVALID_PHASE');
  });
});
