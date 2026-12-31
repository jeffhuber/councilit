import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCouncilReadout, computeAssuranceLevel, getAssuranceSummary } from '@councilit/shared';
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

describe('M10.2b: External Deliberation Import, Provenance, Assurance Levels & VENDOR_MISMATCH Remediation', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('imports 4 external proposals & critiques as non-quorum relayed records, enforces Quorate dispositions, and tags readouts', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    // Start manual council with a verified Devin Chair
    const chairToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    })).rawToken;

    const startOut = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'BYOO External Import Test', problem: 'Compare integration topologies.', panel: 'manual', chair: 'devin-council-bot' },
    })).result!.content![0].text);
    const councilId = startOut.councilId as string;

    // Import 4 external proposals in a single atomic batch
    const importRes = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_post',
      arguments: {
        council_id: councilId,
        expected_brief_revision: 1,
        external_metadata: { sourceOrchestrator: 't3-code', sourceHarness: 'codex-cos' },
        external_entries: [
          { kind: 'proposal', summary: 'Claude external view', body: 'Use MCP-only coordination.', external_metadata: { claimedParticipant: 'Claude', claimedModel: 'claude-opus-5.6' } },
          { kind: 'proposal', summary: 'Codex external view', body: 'Keep Hub deterministic.', external_metadata: { claimedParticipant: 'Codex', claimedModel: 'gpt-5-codex' } },
          { kind: 'proposal', summary: 'Gemini external view', body: 'Preserve blind R1 sealing.', external_metadata: { claimedParticipant: 'Gemini', claimedModel: 'gemini-4-neon' } },
          { kind: 'proposal', summary: 'Grok external view', body: 'Track provenance strictly.', external_metadata: { claimedParticipant: 'Grok', claimedModel: 'grok-4.7' } },
        ],
      },
    })).result!.content![0].text);
    expect([importRes.importedCount, importRes.acceptedCount]).toEqual([4, 4]);
    expect(importRes.assurance.verifiedVendorCount).toBe(0);
    expect(importRes.assurance.relayedContributionCount).toBe(4);
    expect(importRes.assurance.assuranceLevel).toBe('advisory_insufficient_quorum');
    // Relay import never mutates council.seats or triggers Round 1 auto-unseal
    const afterImport = (await store.getCouncil(councilId))!;
    expect(afterImport.status).toBe('round1_blind');
    expect(afterImport.seats.some((s) => s.seatId === 'owner')).toBe(false);

    // External import screens PII/secrets fail-closed and rejects relayed sign_off
    const piiImport = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_post',
      arguments: { council_id: councilId, expected_brief_revision: 1, provenance: 'relayed_by_orchestrator', kind: 'proposal', summary: 'Secret leak', body: 'Key sk-ant-api03-1234567890abcdefghij1234567890' },
    });
    expect(piiImport.error?.data?.code).toBe('SENSITIVE_DATA_DETECTED');
    const relaySignOff = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_post',
      arguments: { council_id: councilId, expected_brief_revision: 1, provenance: 'relayed_by_orchestrator', kind: 'sign_off', summary: 'Fake signoff', body: 'Approved' },
    });
    expect(relaySignOff.error?.data?.code).toBe('INVALID_KIND');

    // Non-owner seat cannot relay external_entries or self-assert verified_vendor provenance
    const peerToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId, seatId: 'claude',
      vendor: 'anthropic', modelId: 'claude-sonnet-4-6', scopes: ['council:read', 'council:post', 'council:vendor_verified'],
    })).rawToken;
    const forbiddenRelay = await mcpCall(baseUrl, peerToken, 'tools/call', {
      name: 'council_post',
      arguments: { council_id: councilId, expected_brief_revision: 1, provenance: 'relayed_by_orchestrator', kind: 'proposal', summary: 'Sneak', body: 'Sneak' },
    });
    expect(forbiddenRelay.error?.data?.code).toBe('OWNER_ONLY');
    const invalidProv = await mcpCall(baseUrl, peerToken, 'tools/call', {
      name: 'council_post',
      arguments: { council_id: councilId, expected_brief_revision: 1, provenance: 'verified_vendor', kind: 'proposal', summary: 'Spoof', body: 'Spoof' },
    });
    expect(invalidProv.error?.data?.code).toBe('INVALID_INPUT');

    // Unseal -> Chair publishes Draft v1 -> assurance becomes externally_deliberated_chair_reviewed (still NOT verified_council!)
    await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_unseal', arguments: { council_id: councilId } });
    const draft1 = JSON.parse((await mcpCall(baseUrl, chairToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: {
        council_id: councilId, expected_brief_revision: 1, expected_draft_hash: null,
        markdown: '## Synthesis v1\nCombine MCP coordination with strict provenance.',
        what_could_change: 'Verified vendor critique.', version_note: 'Draft v1 from external deliberation',
      },
    })).result!.content![0].text);
    const afterDraft1 = (await store.getCouncil(councilId))!;
    expect(computeAssuranceLevel(afterDraft1)).toBe('externally_deliberated_chair_reviewed');
    expect(getAssuranceSummary(afterDraft1).verifiedVendorCount).toBe(1); // Only Chair is verified; 4 relayed posts = 0 verified vendors

    // Import an external critique with a blocking P1 finding -> Quorate rejects whitewashing without explicit disposition
    const extCrit = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_post',
      arguments: {
        council_id: councilId, expected_brief_revision: 1, expected_draft_hash: draft1.draft.draftHash,
        kind: 'critique', provenance: 'relayed_by_orchestrator',
        summary: 'External split-brain attack', body: 'Draft v1 omits split-brain recovery.',
        external_metadata: { sourceOrchestrator: 't3-code', claimedParticipant: 'Claude' },
        findings: [{ severity: 'P1', summary: 'Missing recovery path', evidence: 'No recovery tool listed', proposedFix: 'Add non-destructive recovery.' }],
      },
    })).result!.content![0].text);
    expect(extCrit.accepted).toBe(true);
    expect(extCrit.contribution.vendorVerified).toBe(false);
    expect(extCrit.contribution.provenance).toBe('relayed_by_orchestrator');
    const findingId = extCrit.contribution.findings[0].id as string;

    const whitewashAttempt = await mcpCall(baseUrl, chairToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: {
        council_id: councilId, expected_brief_revision: 1, expected_draft_hash: draft1.draft.draftHash,
        markdown: '## Synthesis v2\nIgnored finding.', what_could_change: 'Nothing.', version_note: 'v2',
      },
    });
    expect(whitewashAttempt.error?.data?.code).toBe('QUORATE_DROPPED_FINDING');

    // Explicit Chair disposition resolves the relayed P1 finding cleanly
    const draft2 = JSON.parse((await mcpCall(baseUrl, chairToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: {
        council_id: councilId, expected_brief_revision: 1, expected_draft_hash: draft1.draft.draftHash,
        markdown: '## Synthesis v2\nAdded non-destructive recovery path.', what_could_change: 'New evidence.', version_note: 'v2',
        dispositions: [{ findingId, decision: 'accepted', reason: 'Added recovery path to synthesis.' }],
      },
    })).result!.content![0].text);
    expect(draft2.draft.version).toBe(2);

    // Readout explicitly surfaces Assurance level and Relayed non-quorum tags
    const dossier = buildCouncilReadout((await store.getCouncil(councilId))!, { mode: 'dossier' }).markdown;
    expect(dossier).toContain('Externally Deliberated, Chair-Reviewed');
    expect(dossier).toContain('[Relayed · Non-Quorum · claimed: Claude]');
  });

  it('preserves VENDOR_MISMATCH on Chair impersonation and returns actionable remediation guidance', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    // Start a council where verified seat 'chatgpt' is Chair, and issue an unattested OAuth owner token with seatId 'chatgpt'
    const startOut = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: {
        title: 'Impersonation Guard', problem: 'Ensure VENDOR_MISMATCH stays strict with remediation.',
        chairSeatId: 'chatgpt',
        seats: [
          { seatId: 'chatgpt', displayName: 'ChatGPT Chair', vendor: 'openai', vendorVerified: true, wakeMode: 'manual', role: 'chair' },
          { seatId: 'claude', displayName: 'Claude', vendor: 'anthropic', vendorVerified: true, wakeMode: 'manual', role: 'proposer' },
        ],
      },
    })).result!.content![0].text);
    const unattestedOAuth = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'chatgpt',
      vendor: 'custom', modelId: 'vendor-managed', scopes: ['council:read', 'council:post', 'council:chair', 'council:owner'],
    })).rawToken;

    await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_unseal', arguments: { council_id: startOut.councilId } });
    const impersonate = await mcpCall(baseUrl, unattestedOAuth, 'tools/call', {
      name: 'council_propose_draft',
      arguments: {
        council_id: startOut.councilId, expected_brief_revision: 1, expected_draft_hash: null,
        markdown: '## Impersonated synthesis', what_could_change: 'N/A', version_note: 'v1',
      },
    });
    expect(impersonate.error?.data?.code).toBe('VENDOR_MISMATCH');
    expect(impersonate.error?.data?.blockerCode).toBe('VENDOR_ATTESTATION_REQUIRED');
    expect(impersonate.error?.data?.remediation).toContain('autonomous Chair');
  });
});
