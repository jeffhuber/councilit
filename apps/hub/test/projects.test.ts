import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Workspace-Scoped Projects API & Council Seeding', () => {
  let hub: HubInstance | null = null;
  const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  async function startHub() {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    return { baseUrl: `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`, store };
  }

  const baseSeats = [
    { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
    { seatId: 'p1', displayName: 'P1', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
  ];

  it('supports project CRUD, council seeding, filtering, moving, and CAS-safe detach on delete', async () => {
    const { baseUrl, store } = await startHub();
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal',
        name: 'Robotics Hardware',
        color: 'terracotta',
        icon: 'cpu',
        defaultContext: 'Fits on a 4ft lab bench.',
        defaultConstraints: ['Budget <= $12,000', 'Ships to Pittsburgh'],
      }),
    });
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as { project: { id: string; color: string } };
    expect(project.id).toMatch(/^prj_/);

    const patchRes = await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Robotics Lab', color: 'slate' }),
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { project: { name: string } }).project.name).toBe('Robotics Lab');

    // Rejects malformed non-string constraints instead of silently dropping
    const badConstraints = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal',
        projectId: project.id,
        title: 'Bad Constraints',
        problem: 'Test non-string constraint validation.',
        constraints: ['ok', 123],
        chairSeatId: 'chair-1',
        seats: baseSeats,
      }),
    });
    expect(badConstraints.status).toBe(400);

    const cRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal',
        projectId: project.id,
        title: 'Dual-Arm Selection',
        problem: 'Compare I2RT YAM vs ALOHA for tabletop assembly.',
        constraints: ['Ships to Pittsburgh', 'Open-source SDK'],
        chairSeatId: 'chair-1',
        seats: baseSeats,
      }),
    });
    expect(cRes.status).toBe(201);
    const { council } = (await cRes.json()) as { council: { id: string; projectId: string; problem: string; constraints: string[]; updatedAt: string; nextCursor: number } };
    expect(council.projectId).toBe(project.id);
    expect(council.problem).toContain('[Project Context: Robotics Lab]');
    expect(council.constraints).toEqual(['Budget <= $12,000', 'Ships to Pittsburgh', 'Open-source SDK']);

    const filtered = (await (await fetch(`${baseUrl}/api/councils?workspace=personal&projectId=${project.id}`, { headers: adminHeaders })).json()) as { councils: Array<{ id: string }> };
    expect(filtered.councils.map((c) => c.id)).toEqual([council.id]);

    expect((await fetch(`${baseUrl}/api/councils/${council.id}/project`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ projectId: null }) })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/councils/${council.id}/project`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ projectId: project.id }) })).status).toBe(200);

    const beforeDel = (await store.getCouncil(council.id))!;
    expect((await fetch(`${baseUrl}/api/projects/${project.id}`, { method: 'DELETE', headers: adminHeaders })).status).toBe(200);
    const afterDel = (await store.getCouncil(council.id))!;
    expect(afterDel.projectId).toBeNull();
    // Stale CAS write captured before delete must fail cleanly
    expect(await store.saveCouncilIfUnchanged(beforeDel, beforeDel.updatedAt, beforeDel.nextCursor)).toBe(false);
  });

  it('enforces strict workspace isolation across REST and MCP council creation', async () => {
    const { baseUrl } = await startHub();
    const { project: angelProj } = (await (await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ workspaceId: 'angel', name: 'Angel Private' }),
    })).json()) as { project: { id: string } };

    const crossCreate = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ workspaceId: 'personal', projectId: angelProj.id, title: 'Cross', problem: 'Should fail workspace check.', chairSeatId: 'chair-1', seats: baseSeats }),
    });
    expect(crossCreate.status).toBe(403);

    const { council } = (await (await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ workspaceId: 'personal', title: 'Personal Only', problem: 'Strictly personal council.', chairSeatId: 'chair-1', seats: baseSeats }),
    })).json()) as { council: { id: string } };
    expect((await fetch(`${baseUrl}/api/councils/${council.id}/project`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ projectId: angelProj.id }) })).status).toBe(403);

    // MCP council_start must also reject cross-workspace projectId
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...adminHeaders, Accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'council_start',
          arguments: { workspaceId: 'personal', projectId: angelProj.id, title: 'MCP Cross', problem: 'Cross-workspace via MCP.' },
        },
      }),
    });
    const mcpBody = (await mcpRes.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: { message?: string } };
    const errText = mcpBody.error?.message ?? mcpBody.result?.content?.[0]?.text ?? '';
    expect(errText).toMatch(/different workspace|PROJECT_WORKSPACE_MISMATCH/i);
  });
});
