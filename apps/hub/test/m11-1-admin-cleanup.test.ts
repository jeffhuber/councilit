import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('M11.1 — Safe Empty Workspace Cleanup', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  it('deletes only truly empty non-default workspaces and enforces admin ACL fail-closed', async () => {
    hub = createHubApp({
      ownerAdminKey: 'owner-secret-m11',
      publicBaseUrl: 'http://127.0.0.1:0',
      googleAuth: {
        sessionSecret: 'm11-session-secret',
        userWorkspaces: {
          'owner@example.com': { workspaces: ['personal'], isAdmin: true },
          'seeded@example.com': ['seeded_ws'],
        },
      },
      slack: { allowedWorkspaces: ['slack_ws'] },
    });
    const server = hub.server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ownerHeaders = { Authorization: 'Bearer owner-secret-m11', 'Content-Type': 'application/json' };

    const mkEmpty = await fetch(`${base}/api/admin/workspaces`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ id: 'legacy_empty', displayName: 'Legacy Empty' }),
    });
    expect(mkEmpty.status).toBe(201);

    const mkBusy = await fetch(`${base}/api/admin/workspaces`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ id: 'legacy_busy', displayName: 'Legacy Busy' }),
    });
    expect(mkBusy.status).toBe(201);
    const c = createCouncil({
      id: 'CI-BUSY-1',
      workspaceId: 'legacy_busy',
      title: 'Existing council',
      problem: 'Keep this workspace protected.',
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'manual', role: 'chair', leaseSeconds: 300 },
      ],
    });
    await hub.store.createCouncilIfAbsent(c);

    // Workspace with active OAuth code or webhook subscription fails closed with 409
    await hub.store.ensureWorkspaces(['legacy_oauth', 'legacy_sub', 'slack_ws']);
    await hub.store.saveOAuthCode({
      code: 'code_1',
      clientId: 'cli_1',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeChallenge: 'a'.repeat(43),
      seatId: 'claude',
      vendor: 'anthropic',
      workspaceId: 'legacy_oauth',
      scopes: ['council:read'],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await hub.store.saveSubscription({
      id: 'sub_1',
      workspaceId: 'legacy_sub',
      councilId: null,
      seatId: 'owner',
      tokenId: null,
      isAdmin: true,
      eventTypes: ['council.created'],
      webhookUrl: 'https://example.com/hook',
      signingSecret: 'sec',
      active: true,
      createdAt: new Date().toISOString(),
    });
    expect((await fetch(`${base}/api/admin/workspaces/legacy_oauth`, { method: 'DELETE', headers: ownerHeaders })).status).toBe(409);
    expect((await fetch(`${base}/api/admin/workspaces/legacy_sub`, { method: 'DELETE', headers: ownerHeaders })).status).toBe(409);
    expect((await fetch(`${base}/api/admin/workspaces/slack_ws`, { method: 'DELETE', headers: ownerHeaders })).status).toBe(409);

    // Cookie-session admin without access to 'legacy_empty' gets 403 forbidden_workspace
    await hub.store.saveUserSession({
      id: 'sess-owner',
      email: 'owner@example.com',
      name: 'Owner',
      picture: null,
      allowedWorkspaces: ['personal'],
      finalizeWorkspaces: ['personal'],
      isAdmin: true,
      authMethod: 'google',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
    });
    const sig = createHmac('sha256', 'm11-session-secret').update('sess-owner').digest('base64url');
    const cookieForbidden = await fetch(`${base}/api/admin/workspaces/legacy_empty`, {
      method: 'DELETE',
      headers: { Cookie: `ci_session=sess-owner.${sig}` },
    });
    expect(cookieForbidden.status).toBe(403);

    // Default 'personal' cannot be deleted
    expect((await fetch(`${base}/api/admin/workspaces/personal`, { method: 'DELETE', headers: ownerHeaders })).status).toBe(400);
    // Non-empty workspace fails closed with 409
    expect((await fetch(`${base}/api/admin/workspaces/legacy_busy`, { method: 'DELETE', headers: ownerHeaders })).status).toBe(409);
    // Workspace referenced by env-seeded user fails closed with 409
    await hub.store.ensureWorkspaces(['seeded_ws']);
    expect((await fetch(`${base}/api/admin/workspaces/seeded_ws`, { method: 'DELETE', headers: ownerHeaders })).status).toBe(409);

    // Global owner-key admin deletes truly empty workspace cleanly
    const delEmpty = await fetch(`${base}/api/admin/workspaces/legacy_empty`, { method: 'DELETE', headers: ownerHeaders });
    expect(delEmpty.status).toBe(200);
    expect(await delEmpty.json()).toEqual({ ok: true, id: 'legacy_empty' });
    expect((await fetch(`${base}/api/admin/workspaces/legacy_empty`, { method: 'DELETE', headers: ownerHeaders })).status).toBe(404);
    expect((await fetch(`${base}/api/admin/workspaces/legacy_busy`, { method: 'DELETE' })).status).toBe(401);
  });

  it('derives Hub admin status strictly from explicit isAdmin flags (never from personal workspace membership) and revokes sessions on admin demotion', async () => {
    hub = createHubApp({
      ownerAdminKey: 'owner-secret-explicit',
      publicBaseUrl: 'http://127.0.0.1:0',
      googleAuth: {
        sessionSecret: 'explicit-admin-sec',
        userWorkspaces: {
          'member@example.com': ['personal'],
          'custom-admin@example.com': { workspaces: ['ops'], isAdmin: true },
        },
      },
    });
    const server = hub.server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ownerHeaders = { Authorization: 'Bearer owner-secret-explicit', 'Content-Type': 'application/json' };

    // Membership in 'personal' alone does NOT confer admin rights
    expect(await hub.auth.resolveUserAccess('member@example.com')).toEqual({
      allowedWorkspaces: ['personal'],
      finalizeWorkspaces: [],
      isAdmin: false,
    });
    // Explicit isAdmin: true confers admin rights even without 'personal'
    expect(await hub.auth.resolveUserAccess('custom-admin@example.com')).toEqual({
      allowedWorkspaces: ['ops'],
      finalizeWorkspaces: ['ops'],
      isAdmin: true,
    });

    const listRes = await fetch(`${base}/api/admin/users`, { headers: ownerHeaders });
    expect(listRes.status).toBe(200);
    const { users } = (await listRes.json()) as { users: Array<{ email: string; isAdmin: boolean; finalizeWorkspaces: string[] }> };
    expect(users.find((u) => u.email === 'member@example.com')).toMatchObject({ isAdmin: false, finalizeWorkspaces: [] });
    expect(users.find((u) => u.email === 'custom-admin@example.com')).toMatchObject({ isAdmin: true, finalizeWorkspaces: ['ops'] });

    // Demoting an explicit env-seeded admin immediately revokes active sessions
    await hub.store.saveUserSession({
      id: 'sess-custom-admin',
      email: 'custom-admin@example.com',
      name: 'Custom Admin',
      picture: null,
      allowedWorkspaces: ['ops'],
      finalizeWorkspaces: ['ops'],
      isAdmin: true,
      authMethod: 'google',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
    });
    const demote = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ email: 'custom-admin@example.com', allowedWorkspaces: ['ops'], finalizeWorkspaces: ['ops'], isAdmin: false }),
    });
    expect(demote.status).toBe(200);
    expect(((await demote.json()) as { revokedSessions: number }).revokedSessions).toBe(1);
  });
});
