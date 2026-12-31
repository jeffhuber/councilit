import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { acceptDraft, closeBlindRound, createCouncil, proposeDraft, submitContribution } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

const FAKE_AWS_KEY = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const BASE_SEATS = [
  { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual' as const, role: 'chair' as const },
  { seatId: 'p1', displayName: 'P1', vendor: 'openai', wakeMode: 'manual' as const, role: 'proposer' as const },
];

async function mcpCall(baseUrl: string, token: string, method: string, params?: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: { content?: Array<{ text: string }>; tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> };
    error?: { code: number; message: string; data?: { code?: string; acknowledgmentHash?: string } };
  };
}

describe('M10.1: MCP council_capabilities & council_start grounding/memory parity', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  async function startHub(opts?: Parameters<typeof createHubApp>[0]) {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret', ...opts });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    return { baseUrl: `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`, store };
  }

  it('exposes council_capabilities with strict room/workspace ACLs and accurate panel discovery', async () => {
    const { baseUrl } = await startHub({
      cloudProviders: { anthropicApiKey: 'sk-ant-test', openaiApiKey: 'sk-openai-test' },
    });

    const list = await mcpCall(baseUrl, 'owner-secret', 'tools/list');
    const tools = list.result?.tools ?? [];
    expect(tools.some((t) => t.name === 'council_capabilities')).toBe(true);
    const startTool = tools.find((t) => t.name === 'council_start');
    expect(startTool?.inputSchema?.properties).toHaveProperty('enableWebGrounding');
    expect(startTool?.inputSchema?.properties).toHaveProperty('includeDecisionMemory');

    // Owner discovers capabilities: hosted_cloud is available, recommendedPanel stays 'manual' (zero silent paid spillover)
    const capRes = await mcpCall(baseUrl, 'owner-secret', 'tools/call', { name: 'council_capabilities', arguments: { workspaceId: 'personal' } });
    const cap = JSON.parse(capRes.result!.content![0].text) as {
      workspaceId: string; warRoomBaseUrl: string;
      hostedCloud: { availableCount: number; requiresOptIn: boolean };
      availablePanels: string[]; recommendedPanel: string; chairOptions: string[];
    };
    expect(cap.workspaceId).toBe('personal');
    expect(cap.warRoomBaseUrl).toBe('https://councilit.ai');
    expect(cap.hostedCloud.availableCount).toBe(2);
    expect(cap.hostedCloud.requiresOptIn).toBe(true);
    expect(cap.availablePanels).toEqual(['hosted_cloud', 'manual']);
    expect(cap.recommendedPanel).toBe('manual');
    expect(cap.chairOptions).toContain('hub-chair');

    // Room-scoped seat token cannot inspect workspace capabilities
    const roomTok = await hub!.auth.issueSeatToken({ workspaceId: 'personal', councilId: 'CI-ROOM', seatId: 'p1', vendor: 'openai', modelId: 'gpt', scopes: ['council:read'] });
    const roomErr = await mcpCall(baseUrl, roomTok.rawToken, 'tools/call', { name: 'council_capabilities', arguments: {} });
    expect(roomErr.error?.data?.code).toBe('FORBIDDEN_ROOM');

    // Non-global workspace token cannot inspect another workspace
    const wsTok = await hub!.auth.issueSeatToken({ workspaceId: 'team_ops', councilId: null, seatId: 'ops-chair', vendor: 'anthropic', modelId: 'claude', scopes: ['council:read', 'council:chair'] });
    const crossErr = await mcpCall(baseUrl, wsTok.rawToken, 'tools/call', { name: 'council_capabilities', arguments: { workspaceId: 'personal' } });
    expect(crossErr.error?.data?.code).toBe('FORBIDDEN_WORKSPACE');
    const ownCap = await mcpCall(baseUrl, wsTok.rawToken, 'tools/call', { name: 'council_capabilities', arguments: {} });
    expect(JSON.parse(ownCap.result!.content![0].text).workspaceId).toBe('team_ops');
  });

  it('supports enableWebGrounding (fail-closed on confidential) and includeDecisionMemory with data-class isolation & PII guard on MCP council_start', async () => {
    const { baseUrl, store } = await startHub();
    const seedAccepted = async (id: string, dataClass: 'public' | 'personal_nonsensitive' | 'confidential', title: string, md: string) => {
      const c = createCouncil({ id, workspaceId: 'personal', dataClass, title, problem: 'Evaluate database pooling strategy.', chairSeatId: 'chair-1', seats: BASE_SEATS });
      submitContribution(c, { seatId: 'p1', expectedBriefRevision: 1, kind: 'proposal', summary: 'P1', body: 'Analysis' });
      if (c.status === 'round1_blind') closeBlindRound(c);
      const d = proposeDraft(c, { chairSeatId: 'chair-1', expectedBriefRevision: 1, markdown: md, whatCouldChange: 'Latency.', versionNote: 'v1' });
      acceptDraft(c, 'owner', d.draftHash);
      await store.createCouncilIfAbsent(c, 'council.created', 'owner');
    };
    await seedAccepted('CI-MEM-PUB', 'public', 'Public database pooling guide', 'Use PgBouncer transaction pooling.');
    await seedAccepted('CI-MEM-CONF', 'confidential', 'Confidential database pooling secrets', `Rotate key ${FAKE_AWS_KEY} quarterly.`);

    // Non-confidential council: enableWebGrounding=true succeeds, includeDecisionMemory attaches public recall only (never confidential)
    const okRes = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'Database pooling next phase', problem: 'Review database pooling architecture.', dataClass: 'personal_nonsensitive', enableWebGrounding: true, includeDecisionMemory: true },
    });
    const okPayload = JSON.parse(okRes.result!.content![0].text) as { councilId: string; enableWebGrounding: boolean; decisionMemoryAttached: boolean };
    expect(okPayload.enableWebGrounding).toBe(true);
    expect(okPayload.decisionMemoryAttached).toBe(true);
    const savedOk = (await store.getCouncil(okPayload.councilId))!;
    expect(savedOk.attachments).toHaveLength(1);
    const memFile = (await store.getAttachmentFile(savedOk.id, savedOk.attachments[0].id))!;
    const memText = memFile.dataBytes.toString('utf8');
    expect(memText).toContain('CI-MEM-PUB');
    expect(memText).not.toContain('CI-MEM-CONF');

    // Confidential council: enableWebGrounding fails closed to false, and blanket boolean acknowledge_sensitive_data=true cannot bypass recalled memory PII; exact acknowledgment_hash is required
    const blockedRes = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'Confidential database pooling review', problem: 'Review confidential database pooling secrets.', dataClass: 'confidential', enableWebGrounding: true, includeDecisionMemory: true, acknowledge_sensitive_data: true },
    });
    expect(blockedRes.error?.data?.code).toBe('SENSITIVE_DATA_DETECTED');
    const ackHash = blockedRes.error?.data?.acknowledgmentHash;
    expect(ackHash).toMatch(/^sha256:/);

    const ackedRes = await mcpCall(baseUrl, 'owner-secret', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'Confidential database pooling review', problem: 'Review confidential database pooling secrets.', dataClass: 'confidential', enableWebGrounding: true, includeDecisionMemory: true, acknowledgment_hash: ackHash },
    });
    const ackedPayload = JSON.parse(ackedRes.result!.content![0].text) as { councilId: string; enableWebGrounding: boolean; decisionMemoryAttached: boolean };
    expect(ackedPayload.enableWebGrounding).toBe(false);
    expect(ackedPayload.decisionMemoryAttached).toBe(true);
  });
});
