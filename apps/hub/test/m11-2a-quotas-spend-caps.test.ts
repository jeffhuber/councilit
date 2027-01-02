import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('M11.2a — Per-User Quotas & Global $50/day Hub Spend Circuit Breaker', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('enforces $2 per-council clamping, 20-council / $20 credit / 2-concurrent caps, in-flight reservations, and $50/day global breaker', async () => {
    const now = new Date().toISOString();
    hub = createHubApp({
      ownerAdminKey: 'owner-secret-q', publicBaseUrl: 'http://127.0.0.1:0', cloudProviders: { dailySpendCapUsd: 50.0 },
      googleAuth: {
        sessionSecret: 'quota-sess-sec',
        userWorkspaces: { 'owner@example.com': { workspaces: ['personal'], isAdmin: true }, 'beta@example.com': { workspaces: ['u_beta01'], finalizeWorkspaces: ['u_beta01'] } },
      },
    });
    await hub.store.ensureWorkspaces(['u_beta01']);
    await hub.store.upsertUserQuota({
      email: 'beta@example.com', workspaceId: 'u_beta01', inviteId: null,
      maxCouncils: 20, creditCapUsd: 20.0, perCouncilCapUsd: 2.0, councilsUsed: 0, spendUsd: 0, createdAt: now, updatedAt: now,
    });
    await hub.store.saveUserSession({
      id: 'sess-beta', email: 'beta@example.com', name: 'Beta', picture: null,
      allowedWorkspaces: ['u_beta01'], finalizeWorkspaces: ['u_beta01'], isAdmin: false, authMethod: 'google',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: now,
    });
    const betaCookie = `ci_session=sess-beta.${createHmac('sha256', 'quota-sess-sec').update('sess-beta').digest('base64url')}`;

    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const me = (await (await fetch(`${base}/auth/me`, { headers: { Cookie: betaCookie } })).json()) as { quota: { maxCouncils: number; creditCapUsd: number; perCouncilCapUsd: number } };
    expect(me.quota).toMatchObject({ maxCouncils: 20, creditCapUsd: 20, perCouncilCapUsd: 2 });

    const startCouncil = (id: string, requestedCap: unknown = 10) =>
      fetch(`${base}/api/councils`, {
        method: 'POST', headers: { Cookie: betaCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id, workspaceId: 'u_beta01', title: `Decision ${id}`, problem: 'Weigh options carefully.',
          allowPaidCloudSeats: true, budgetCapUsd: requestedCap, chairSeatId: 'chair-1',
          seats: [{ seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'manual', role: 'chair', leaseSeconds: 300 }],
        }),
      });

    // Invalid budgetCapUsd fails closed with 400; valid $10 gets clamped to $2
    expect((await startCouncil('CI-BAD', 'not-a-number')).status).toBe(400);
    const c1Res = await startCouncil('CI-Q1', 10);
    expect(c1Res.status).toBe(201);
    expect(((await c1Res.json()) as { council: { budgetCapUsd: number } }).council.budgetCapUsd).toBe(2);

    // 2nd concurrent council allowed; 3rd hits 429; councils waiting on human (needs_preference) do not block
    expect((await startCouncil('CI-Q2', 10)).status).toBe(201);
    expect((await startCouncil('CI-Q3', 10)).status).toBe(429);
    const c2 = (await hub.store.getCouncil('CI-Q2'))!; c2.status = 'needs_preference'; await hub.store.saveCouncil(c2);
    expect((await startCouncil('CI-Q3', 10)).status).toBe(201);

    // In-flight reservations prevent concurrent overshoot of $20 credit cap and $50 daily cap
    const r1 = await hub.store.claimHostedSpendReservation({ reservationId: 'res-1', workspaceId: 'u_beta01', councilId: 'CI-Q1', reserveUsd: 15, dailyCapUsd: 50 });
    expect(r1).toEqual({ ok: true });
    const r2 = await hub.store.claimHostedSpendReservation({ reservationId: 'res-2', workspaceId: 'u_beta01', councilId: 'CI-Q3', reserveUsd: 6, dailyCapUsd: 50 });
    expect(r2).toMatchObject({ ok: false, code: 'credit_cap' });
    await hub.store.settleHostedSpendReservation({ reservationId: 'res-1', workspaceId: 'u_beta01', councilId: 'CI-Q1', actualCostUsd: 20 });
    expect((await hub.store.getUserQuota('beta@example.com'))?.spendUsd).toBe(20);
    expect((await startCouncil('CI-Q5', 2)).status).toBe(402);

    // /api/capabilities exposes non-sensitive hostedSpendLimits only when authenticated (never raw spend totals)
    const unauthCaps = (await (await fetch(`${base}/api/capabilities`)).json()) as Record<string, unknown>;
    expect('hostedSpendLimits' in unauthCaps).toBe(false);
    const beforeCap = (await (await fetch(`${base}/api/capabilities?workspace=u_beta01`, { headers: { Cookie: betaCookie } })).json()) as {
      hostedSpendLimits?: Record<string, unknown>;
    };
    expect(beforeCap.hostedSpendLimits).toEqual({ workspaceDailyCapUsd: 10, globalDailyCapUsd: 50, globalDailyCapReached: false });

    // Additional $30 global spend trips $50/day Hub circuit breaker fail-closed (503) even for admin
    await hub.store.recordHostedSpend({ workspaceId: 'personal', councilId: 'CI-ADM', costUsd: 30 });
    expect(await hub.store.getGlobalHostedSpendLast24h()).toBe(50);
    const dailyBlocked = await fetch(`${base}/api/councils`, {
      method: 'POST', headers: { Authorization: 'Bearer owner-secret-q', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'CI-DAILY-CAP', workspaceId: 'personal', title: 'Over daily cap', problem: 'Should block at $50/day.',
        allowPaidCloudSeats: true, budgetCapUsd: 2, chairSeatId: 'chair-1',
        seats: [{ seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'manual', role: 'chair', leaseSeconds: 300 }],
      }),
    });
    expect(dailyBlocked.status).toBe(503);
    expect(((await dailyBlocked.json()) as { error: string }).error).toBe('hub_daily_spend_cap_reached');

    const betaCaps = (await (await fetch(`${base}/api/capabilities?workspace=u_beta01`, { headers: { Cookie: betaCookie } })).json()) as {
      hostedSpendLimits?: Record<string, unknown>;
      runnerStatus?: { online: boolean; lastSeenAt?: string | null };
    };
    expect(betaCaps.hostedSpendLimits).toEqual({ workspaceDailyCapUsd: 10, globalDailyCapUsd: 50, globalDailyCapReached: true });
    expect(Object.keys(betaCaps.hostedSpendLimits ?? {}).sort()).toEqual(['globalDailyCapReached', 'globalDailyCapUsd', 'workspaceDailyCapUsd']);
    expect(betaCaps.runnerStatus).toMatchObject({ online: false, lastSeenAt: null });

    // Paired runner token lastSeenAt surfaces when runner is offline for its workspace
    const seenAt = '2027-01-02T09:15:00.000Z';
    await hub.store.saveRunnerToken({
      id: 'rt_seen_1', tokenHash: 'hash_seen_1', workspaceId: 'u_beta01', label: 'Mac Studio',
      createdBy: 'beta@example.com', revokedAt: null, lastSeenAt: seenAt, createdAt: now,
    });
    const betaCapsWithSeen = (await (await fetch(`${base}/api/capabilities?workspace=u_beta01`, { headers: { Cookie: betaCookie } })).json()) as { runnerStatus?: { online: boolean; lastSeenAt?: string | null } };
    expect(betaCapsWithSeen.runnerStatus).toMatchObject({ online: false, lastSeenAt: seenAt });
  });
});
