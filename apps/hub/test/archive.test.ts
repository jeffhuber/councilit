import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Simple Council Archived Flag API', () => {
  let hub: HubInstance | null = null;
  const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };
  const baseSeats = [
    { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
    { seatId: 'p1', displayName: 'P1', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
  ];

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  async function startHub() {
    const store = new MemoryCouncilStore();
    hub = createHubApp({
      store,
      publicBaseUrl: 'http://127.0.0.1:0',
      ownerAdminKey: 'owner-secret',
      googleAuth: { sessionSecret: 'test-session-secret' },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    return { baseUrl: `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`, store };
  }

  it('archives and unarchives councils, filters via ?archived=true|false, and rejects invalid payloads', async () => {
    const { baseUrl } = await startHub();
    const create = async (title: string) => {
      const res = await fetch(`${baseUrl}/api/councils`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          workspaceId: 'personal',
          title,
          problem: 'Evaluate options cleanly for daily dogfooding.',
          chairSeatId: 'chair-1',
          seats: baseSeats,
        }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { council: { id: string; archived: boolean; archivedAt: string | null } }).council;
    };

    const c1 = await create('Active Council');
    const c2 = await create('Old Test Council');
    expect(c1.archived).toBe(false);
    expect(c1.archivedAt).toBeNull();

    // Rejects non-boolean payload
    const badBody = await fetch(`${baseUrl}/api/councils/${c2.id}/archive`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ archived: 'yes' }),
    });
    expect(badBody.status).toBe(400);

    // Rejects invalid and empty query parameters
    expect((await fetch(`${baseUrl}/api/councils?workspace=personal&archived=maybe`, { headers: adminHeaders })).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/councils?workspace=personal&archived=`, { headers: adminHeaders })).status).toBe(400);

    // Archive c2
    const archRes = await fetch(`${baseUrl}/api/councils/${c2.id}/archive`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ archived: true }),
    });
    expect(archRes.status).toBe(200);
    const archived = ((await archRes.json()) as { council: { id: string; archived: boolean; archivedAt: string | null } }).council;
    expect(archived.archived).toBe(true);
    expect(archived.archivedAt).toBeTruthy();

    // Idempotent archive preserves original archivedAt
    const retryRes = await fetch(`${baseUrl}/api/councils/${c2.id}/archive`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ archived: true }),
    });
    expect(retryRes.status).toBe(200);
    expect(((await retryRes.json()) as { council: { archivedAt: string | null } }).council.archivedAt).toBe(archived.archivedAt);

    // Query filters work cleanly while default returns both
    const allList = ((await (await fetch(`${baseUrl}/api/councils?workspace=personal`, { headers: adminHeaders })).json()) as { councils: Array<{ id: string }> }).councils;
    expect(allList.map((c) => c.id).sort()).toEqual([c1.id, c2.id].sort());

    const activeOnly = ((await (await fetch(`${baseUrl}/api/councils?workspace=personal&archived=false`, { headers: adminHeaders })).json()) as { councils: Array<{ id: string }> }).councils;
    expect(activeOnly.map((c) => c.id)).toEqual([c1.id]);

    const archivedOnly = ((await (await fetch(`${baseUrl}/api/councils?workspace=personal&archived=true`, { headers: adminHeaders })).json()) as { councils: Array<{ id: string }> }).councils;
    expect(archivedOnly.map((c) => c.id)).toEqual([c2.id]);

    // Direct GET still works on archived council
    const directRes = await fetch(`${baseUrl}/api/councils/${c2.id}`, { headers: adminHeaders });
    expect(directRes.status).toBe(200);
    expect(((await directRes.json()) as { council: { archived: boolean } }).council.archived).toBe(true);

    // Unarchive c2
    const unarchRes = await fetch(`${baseUrl}/api/councils/${c2.id}/archive`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ archived: false }),
    });
    expect(unarchRes.status).toBe(200);
    const unarchived = ((await unarchRes.json()) as { council: { archived: boolean; archivedAt: string | null } }).council;
    expect(unarchived.archived).toBe(false);
    expect(unarchived.archivedAt).toBeNull();

    // 404 on unknown council
    const missingRes = await fetch(`${baseUrl}/api/councils/CI-MISSING/archive`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ archived: true }),
    });
    expect(missingRes.status).toBe(404);
  });

  it('enforces workspace authorization on PATCH /api/councils/:id/archive', async () => {
    const { baseUrl, store } = await startHub();
    const createRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'team_ops',
        title: 'Ops Council',
        problem: 'Private ops decision.',
        chairSeatId: 'chair-1',
        seats: baseSeats,
      }),
    });
    expect(createRes.status).toBe(201);
    const { council } = (await createRes.json()) as { council: { id: string } };

    // Cookie session limited to 'personal' must be rejected with 403
    const now = new Date().toISOString();
    await store.upsertUserAccess({
      email: 'member@example.com',
      displayName: 'Member',
      allowedWorkspaces: ['personal'],
      isAdmin: false,
      createdAt: now,
      updatedAt: now,
    });
    await store.saveUserSession({
      id: 'sess-personal-only',
      email: 'member@example.com',
      name: 'Member',
      picture: null,
      allowedWorkspaces: ['personal'],
      isAdmin: false,
      authMethod: 'magic_link',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: now,
    });
    const sig = createHmac('sha256', 'test-session-secret').update('sess-personal-only').digest('base64url');
    const forbidden = await fetch(`${baseUrl}/api/councils/${council.id}/archive`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `ci_session=sess-personal-only.${sig}`,
        Origin: baseUrl,
      },
      body: JSON.stringify({ archived: true }),
    });
    expect(forbidden.status).toBe(403);

    // Granting 'team_ops' lets a session with that workspace archive the council, while cross-origin CSRF is blocked
    await store.upsertUserAccess({
      email: 'member@example.com',
      displayName: 'Member',
      allowedWorkspaces: ['personal', 'team_ops'],
      isAdmin: false,
      createdAt: now,
      updatedAt: now,
    });
    await store.saveUserSession({
      id: 'sess-team-ops',
      email: 'member@example.com',
      name: 'Member',
      picture: null,
      allowedWorkspaces: ['personal', 'team_ops'],
      isAdmin: false,
      authMethod: 'magic_link',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: now,
    });
    const opsSig = createHmac('sha256', 'test-session-secret').update('sess-team-ops').digest('base64url');
    const csrfBlocked = await fetch(`${baseUrl}/api/councils/${council.id}/archive`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `ci_session=sess-team-ops.${opsSig}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ archived: true }),
    });
    expect(csrfBlocked.status).toBe(403);

    const allowed = await fetch(`${baseUrl}/api/councils/${council.id}/archive`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `ci_session=sess-team-ops.${opsSig}`,
        Origin: baseUrl,
      },
      body: JSON.stringify({ archived: true }),
    });
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as { council: { archived: boolean } }).council.archived).toBe(true);
  });
});
