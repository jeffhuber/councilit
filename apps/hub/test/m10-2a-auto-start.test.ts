import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { assessChairReadiness, resolveAutonomousPanelAndChair } from '../src/byoo.js';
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

describe('M10.2a: Autonomous council_start, Chair Auth Preflight & Blocker Diagnostics', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('resolves panel="auto" strictly in runner_cli -> offline_ollama -> hosted_cloud (opt-in only) -> manual order', () => {
    const offlineRunner = { online: false, version: null, hostname: null, connectedAt: null, capabilities: null };
    const cliRunner = { online: true, version: '0.2.0', hostname: 'studio', connectedAt: new Date().toISOString(), capabilities: { claude: true, agy: true, codex: false, ollama: true, ollamaModels: ['qwen2.5:14b', 'llama3.3:70b'] } };
    const ollamaOnlyRunner = { online: true, version: '0.2.0', hostname: 'studio', connectedAt: new Date().toISOString(), capabilities: { claude: false, agy: false, codex: false, ollama: true, ollamaModels: ['qwen2.5:14b', 'llama3.3:70b', 'gemma3:27b'] } };
    const allHosted = { anthropic: true, openai: true, google: true };
    const noHosted = { anthropic: false, openai: false, google: false };

    // 1) Online runner with >= 2 CLIs -> runner_cli (dedicated Chair + >=2 proposers + vendor-managed modelId)
    const p1 = resolveAutonomousPanelAndChair({ allowPaidCloudSeats: true, capabilities: { runner: cliRunner, hostedProviders: allHosted, hasDevinWebhook: true } });
    expect([p1.panelResolved, p1.chairSeatId, p1.seats.filter((s) => s.role === 'proposer').length]).toEqual(['runner_cli', 'claude-chair', 2]);
    expect(p1.seats.every((s) => s.modelId === 'vendor-managed')).toBe(true);
    // Chair override replaces old placeholder Chair cleanly (no orphan proposer)
    const p1Override = resolveAutonomousPanelAndChair({ panel: 'manual', chair: 'devin-council-bot', allowPaidCloudSeats: false, capabilities: { runner: offlineRunner, hostedProviders: noHosted, hasDevinWebhook: false } });
    expect(p1Override.seats.some((s) => s.seatId === 'manual-chair')).toBe(false);

    // 2) Online runner with Ollama >= 2 families (no CLIs) -> offline_ollama
    const p2 = resolveAutonomousPanelAndChair({ allowPaidCloudSeats: true, capabilities: { runner: ollamaOnlyRunner, hostedProviders: allHosted, hasDevinWebhook: false } });
    expect([p2.panelResolved, p2.chairSeatId, p2.seats.length]).toEqual(['offline_ollama', 'ollama-chair', 3]);

    // 3) Offline runner + hosted keys WITHOUT allowPaidCloudSeats -> manual fail-closed (zero silent paid spillover; neutral Chair)
    const p3 = resolveAutonomousPanelAndChair({ allowPaidCloudSeats: false, capabilities: { runner: offlineRunner, hostedProviders: allHosted, hasDevinWebhook: false } });
    expect([p3.panelResolved, p3.chairSeatId]).toEqual(['manual', 'manual-chair']);

    // 4) Offline runner + hosted keys WITH allowPaidCloudSeats=true -> hosted_cloud + hub-chair
    const p4 = resolveAutonomousPanelAndChair({ allowPaidCloudSeats: true, capabilities: { runner: offlineRunner, hostedProviders: allHosted, hasDevinWebhook: false } });
    expect([p4.panelResolved, p4.chairSeatId]).toEqual(['hosted_cloud', 'hub-chair']);
    expect(p4.seats.every((s) => s.wakeMode === 'byok_api')).toBe(true);

    // 5) Explicit panel errors fail closed
    expect(() => resolveAutonomousPanelAndChair({ panel: 'hosted_cloud', allowPaidCloudSeats: false, capabilities: { runner: offlineRunner, hostedProviders: allHosted, hasDevinWebhook: false } })).toThrow(/allowPaidCloudSeats/);
    expect(() => resolveAutonomousPanelAndChair({ panel: 'runner_cli', allowPaidCloudSeats: false, capabilities: { runner: offlineRunner, hostedProviders: noHosted, hasDevinWebhook: false } })).toThrow(/online local runner/i);
  });

  it('detects CI-308110 TOKEN_ROOM_MISMATCH before wake and clears once a workspace-scoped council:chair token is issued', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    // Legacy Milestone 0 room-scoped token locked to CI-PILOT-SUV
    await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: 'CI-PILOT-SUV', seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    });

    // council_capabilities surfaces room_scoped_other_only without exposing CI-PILOT-SUV
    const cap1 = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_capabilities', arguments: { chairSeatId: 'devin-council-bot' } })).result!.content![0].text);
    expect(cap1.chairTokenHealth['devin-council-bot']).toBe('room_scoped_other_only');
    expect(JSON.stringify(cap1)).not.toContain('CI-PILOT-SUV');

    // council_start with chair="devin-council-bot" reports TOKEN_ROOM_MISMATCH readiness warning
    const start1 = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'Devin Chair Preflight Test', problem: 'Verify Chair token mismatch detection.', chair: 'devin-council-bot' },
    })).result!.content![0].text);
    expect(start1.chairSeatId).toBe('devin-council-bot');
    expect(start1.chairReadiness.ready).toBe(false);
    expect(start1.chairReadiness.blockerCode).toBe('TOKEN_ROOM_MISMATCH');

    // Issuing a workspace-scoped council:chair token (councilId=null) turns readiness green
    await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'devin-council-bot',
      vendor: 'cognition', modelId: 'devin-bot', scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    });
    const start2 = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'Devin Chair Ready Test', problem: 'Verify workspace Chair token readiness.', chair: 'devin-council-bot' },
    })).result!.content![0].text);
    expect(start2.chairReadiness.ready).toBe(true);
    expect(start2.chairReadiness.blockerCode).toBe('NONE');
    expect(start2.chairReadiness.tokenStatus).toBe('workspace_chair_active');
  });

  it('completes an autonomous panel="auto" hosted council unattended after caller disconnects and checks runner/vendor readiness', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('api.anthropic.com')) {
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ summary: 'Claude proposal', body: 'Recommend Option A with guardrails.', markdown: '## Recommendation\nAdopt Option A.', whatCouldChange: 'Cost spikes.', versionNote: 'Draft v1', dispositions: [], gateOutcomeHint: 'ready_to_accept' }) }],
          usage: { input_tokens: 100, output_tokens: 80 },
        }), { status: 200 });
      }
      if (url.includes('api.openai.com')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ summary: 'OpenAI proposal', body: 'Recommend Option A with monitoring.' }) } }],
          usage: { prompt_tokens: 100, completion_tokens: 60 },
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

    // Caller invokes council_start with panel="auto" + allowPaidCloudSeats=true and never touches it again
    const startRes = JSON.parse((await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'Disconnect-Resilient Auto Council', problem: 'Compare Option A vs Option B.', deliberationDepth: 'quick', allowPaidCloudSeats: true, budgetCapUsd: 2 },
    })).result!.content![0].text);
    expect([startRes.panelResolved, startRes.chairSeatId, startRes.chairReadiness.ready]).toEqual(['hosted_cloud', 'hub-chair', true]);

    // Hub autonomously finishes Blind R1 + hub-chair synthesis -> ready_to_accept
    const deadline = Date.now() + 5000;
    let finished = await store.getCouncil(startRes.councilId);
    while (finished && finished.status !== 'ready_to_accept' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      finished = await store.getCouncil(startRes.councilId);
    }
    expect(finished?.status).toBe('ready_to_accept');
    expect(finished?.drafts).toHaveLength(1);

    // Readiness checks missing Chair auth, vendor attestation mismatch, and missing runner CLI capability
    const offlineCaps = { runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null }, hostedProviders: { anthropic: false, openai: false, google: false }, hasDevinWebhook: true };
    const devinSeat = { seatId: 'devin-council-bot', displayName: 'Devin', vendor: 'cognition', vendorVerified: true, wakeMode: 'push_devin_api' as const, role: 'chair' as const };
    expect(assessChairReadiness({ chairSeat: devinSeat, allowPaidCloudSeats: false, capabilities: offlineCaps, tokenStatus: 'missing' }).blockerCode).toBe('AUTH_REQUIRED');
    expect(assessChairReadiness({ chairSeat: devinSeat, allowPaidCloudSeats: false, capabilities: offlineCaps, tokenStatus: 'vendor_unverified_only' }).blockerCode).toBe('VENDOR_ATTESTATION_REQUIRED');
    expect(assessChairReadiness({ chairSeat: { seatId: 'claude-chair', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'push_runner', role: 'chair' }, allowPaidCloudSeats: false, capabilities: { runner: { online: true, version: '0.2.0', hostname: 'studio', connectedAt: new Date().toISOString(), capabilities: { claude: false, codex: true, agy: true, ollama: false, ollamaModels: [] } }, hostedProviders: { anthropic: false, openai: false, google: false }, hasDevinWebhook: false } }).blockerCode).toBe('PROVIDER_UNAVAILABLE');
  });
});
