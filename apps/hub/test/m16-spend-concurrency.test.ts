import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil } from '@councilit/shared';
import {
  DEFAULT_WORKSPACE_DAILY_SPEND_CAP_USD,
  HostedCloudSeatRunner,
  resolveWorkspaceDailySpendCapUsd,
} from '../src/cloud-seats.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';
import { PostgresQuotasAndOpsStore } from '../src/store-pg-quotas.js';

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

describe('M16.1c — Per-Workspace $10/day Spend Fairness, Concurrency & Lease Fencing', () => {
  let hub: HubInstance | null = null;
  const origWsCapEnv = process.env.HOSTED_WORKSPACE_DAILY_SPEND_CAP_USD;

  afterEach(async () => {
    if (origWsCapEnv === undefined) delete process.env.HOSTED_WORKSPACE_DAILY_SPEND_CAP_USD;
    else process.env.HOSTED_WORKSPACE_DAILY_SPEND_CAP_USD = origWsCapEnv;
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  it('enforces per-workspace $10/day cap on workspace A while workspace B keeps reserving under $50/day global cap', async () => {
    const store = new MemoryCouncilStore();
    await store.ensureWorkspaces(['ws_a', 'ws_b']);

    // Workspace A consumes its $10/day cap (settled + reserved)
    expect(await store.claimHostedSpendReservation({ reservationId: 'a-1', workspaceId: 'ws_a', councilId: 'CI-A1', reserveUsd: 6, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: true });
    await store.settleHostedSpendReservation({ reservationId: 'a-1', workspaceId: 'ws_a', councilId: 'CI-A1', actualCostUsd: 6 });
    expect(await store.claimHostedSpendReservation({ reservationId: 'a-2', workspaceId: 'ws_a', councilId: 'CI-A2', reserveUsd: 4, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: true });

    // Next reservation in workspace A fails with workspace_daily_cap BEFORE starving global cap
    expect(await store.claimHostedSpendReservation({ reservationId: 'a-3', workspaceId: 'ws_a', councilId: 'CI-A2', reserveUsd: 0.5, dailyCapUsd: 50, workspaceDailyCapUsd: 10 }))
      .toEqual({ ok: false, code: 'workspace_daily_cap', limitUsd: 10 });

    // Workspace B stays healthy under the $50/day global breaker
    expect(await store.claimHostedSpendReservation({ reservationId: 'b-1', workspaceId: 'ws_b', councilId: 'CI-B1', reserveUsd: 8, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: true });
    expect(await store.getGlobalHostedSpendLast24h()).toBe(18);

    // End-to-end HostedCloudSeatRunner: ws_a pauses with clear message (0 provider calls); ws_b proceeds
    let fetchCalls = 0;
    const runner = new HostedCloudSeatRunner(store, () => undefined, {
      anthropicApiKey: 'sk-ant-test',
      dailySpendCapUsd: 50,
      workspaceDailySpendCapUsd: 10,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ summary: 'OK', body: 'Hosted proposal from ws_b.' }) }],
          usage: { input_tokens: 100, output_tokens: 50 },
        }), { status: 200 });
      },
    });
    const mkCouncil = (id: string, workspaceId: 'ws_a' | 'ws_b') => createCouncil({
      id, workspaceId, title: `Hosted ${id}`, problem: 'Evaluate spend fairness across workspaces.',
      allowPaidCloudSeats: true, budgetCapUsd: 5, chairSeatId: 'chair-manual',
      seats: [
        { seatId: 'claude-hosted', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
        { seatId: 'chair-manual', displayName: 'Chair', vendor: 'openai', modelId: 'gpt-4.1-mini', wakeMode: 'manual', role: 'chair', leaseSeconds: 300 },
      ],
    });
    await store.createCouncilIfAbsent(mkCouncil('CI-WSA', 'ws_a'));
    await store.createCouncilIfAbsent(mkCouncil('CI-WSB', 'ws_b'));

    expect((await runner.dispatchForCouncil('CI-WSA')).ranProposers).toBe(0);
    expect(fetchCalls).toBe(0);
    expect((await store.getCouncil('CI-WSA'))!.handoffTrace.some((t) => /Workspace 24-hour hosted spend limit \(\$10\.00\) reached/i.test(t.detail))).toBe(true);
    expect((await runner.dispatchForCouncil('CI-WSB')).ranProposers).toBe(1);
    expect(fetchCalls).toBe(1);
  });

  it('rejects duplicate reservationId and keeps double settleHostedSpendReservation idempotent (Memory + Postgres SQL)', async () => {
    const store = new MemoryCouncilStore();
    const now = new Date().toISOString();
    await store.ensureWorkspaces(['u_dup']);
    await store.upsertUserQuota({
      email: 'dup@example.com', workspaceId: 'u_dup', inviteId: null,
      maxCouncils: 10, creditCapUsd: 20, perCouncilCapUsd: 2, councilsUsed: 0, spendUsd: 0, createdAt: now, updatedAt: now,
    });

    expect(await store.claimHostedSpendReservation({ reservationId: 'res-dup-1', workspaceId: 'u_dup', councilId: 'CI-DUP', reserveUsd: 2.5, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: true });
    expect(await store.claimHostedSpendReservation({ reservationId: 'res-dup-1', workspaceId: 'u_dup', councilId: 'CI-DUP', reserveUsd: 2.5, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: false, code: 'daily_cap', limitUsd: 50 });
    expect(await store.getGlobalHostedSpendLast24h()).toBe(2.5);

    // Concurrent double-settle increments user_quotas.spend_usd exactly once
    await Promise.all([
      store.settleHostedSpendReservation({ reservationId: 'res-dup-1', workspaceId: 'u_dup', councilId: 'CI-DUP', actualCostUsd: 1.25 }),
      store.settleHostedSpendReservation({ reservationId: 'res-dup-1', workspaceId: 'u_dup', councilId: 'CI-DUP', actualCostUsd: 1.25 }),
    ]);
    expect((await store.getUserQuota('dup@example.com'))?.spendUsd).toBe(1.25);
    expect(await store.getGlobalHostedSpendLast24h()).toBe(1.25);

    // Zero-cost settlement releases an unused reservation hold
    expect(await store.claimHostedSpendReservation({ reservationId: 'res-rel-1', workspaceId: 'u_dup', councilId: 'CI-DUP', reserveUsd: 3, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: true });
    await store.settleHostedSpendReservation({ reservationId: 'res-rel-1', workspaceId: 'u_dup', councilId: 'CI-DUP', actualCostUsd: 0 });
    expect(await store.getGlobalHostedSpendLast24h()).toBe(1.25);

    // Verify PostgresQuotasAndOpsStore advisory-lock SQL order & settlement idempotency
    const events = new Map<string, { workspaceId: string; costUsd: number; status: 'reserved' | 'settled' }>();
    let advisoryLocks = 0;
    let quotaSpendUpdates = 0;
    const pgStore = new PostgresQuotasAndOpsStore({
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes("pg_advisory_xact_lock(hashtext('hosted_spend_global'))")) { advisoryLocks += 1; return { rowCount: 0, rows: [] }; }
          if (/^BEGIN|^COMMIT|^ROLLBACK/.test(sql)) return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT 1 FROM hosted_spend_events WHERE id = $1')) {
            return events.has(String(params?.[0])) ? { rowCount: 1, rows: [{ '?column?': 1 }] } : { rowCount: 0, rows: [] };
          }
          if (sql.includes('SELECT status FROM hosted_spend_events WHERE id = $1')) {
            const ev = events.get(String(params?.[0]));
            return ev ? { rowCount: 1, rows: [{ status: ev.status }] } : { rowCount: 0, rows: [] };
          }
          if (sql.includes('WHERE workspace_id = $1 AND created_at')) {
            const total = [...events.values()].filter((e) => e.workspaceId === String(params?.[0])).reduce((s, e) => s + e.costUsd, 0);
            return { rowCount: 1, rows: [{ total }] };
          }
          if (sql.includes('FROM hosted_spend_events WHERE created_at')) {
            return { rowCount: 1, rows: [{ total: [...events.values()].reduce((s, e) => s + e.costUsd, 0) }] };
          }
          if (sql.includes('INSERT INTO hosted_spend_events') && sql.includes("'settled'")) {
            events.set(String(params?.[0]), { workspaceId: String(params?.[1]), costUsd: Number(params?.[3]), status: 'settled' });
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes('INSERT INTO hosted_spend_events')) {
            const id = String(params?.[0]);
            if (events.has(id)) return { rowCount: 0, rows: [] };
            events.set(id, { workspaceId: String(params?.[1]), costUsd: Number(params?.[3]), status: 'reserved' });
            return { rowCount: 1, rows: [{ id }] };
          }
          if (sql.includes('UPDATE user_quotas SET spend_usd = spend_usd + $1')) { quotaSpendUpdates += 1; return { rowCount: 1, rows: [] }; }
          return { rowCount: 0, rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as Pool);

    expect(await pgStore.claimHostedSpendReservation({ reservationId: 'pg-1', workspaceId: 'ws_a', councilId: 'CI-PG', reserveUsd: 9, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: true });
    expect(await pgStore.claimHostedSpendReservation({ reservationId: 'pg-1', workspaceId: 'ws_a', councilId: 'CI-PG', reserveUsd: 9, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: false, code: 'daily_cap', limitUsd: 50 });
    expect(await pgStore.claimHostedSpendReservation({ reservationId: 'pg-2', workspaceId: 'ws_a', councilId: 'CI-PG', reserveUsd: 2, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: false, code: 'workspace_daily_cap', limitUsd: 10 });
    expect(await pgStore.claimHostedSpendReservation({ reservationId: 'pg-3', workspaceId: 'ws_b', councilId: 'CI-PG2', reserveUsd: 9, dailyCapUsd: 50, workspaceDailyCapUsd: 10 })).toEqual({ ok: true });
    await pgStore.settleHostedSpendReservation({ reservationId: 'pg-1', workspaceId: 'ws_a', councilId: 'CI-PG', actualCostUsd: 4 });
    await pgStore.settleHostedSpendReservation({ reservationId: 'pg-1', workspaceId: 'ws_a', councilId: 'CI-PG', actualCostUsd: 4 });
    expect(advisoryLocks).toBe(6);
    expect(quotaSpendUpdates).toBe(1);
  });

  it('creates only one council and charges starter user_quotas.councils_used once under concurrent requests', async () => {
    const now = new Date().toISOString();
    hub = createHubApp({
      ownerAdminKey: 'owner-secret-m16',
      publicBaseUrl: 'http://127.0.0.1:0',
      googleAuth: {
        sessionSecret: 'm16-sess-sec',
        userWorkspaces: {
          'owner@example.com': { workspaces: ['personal'], isAdmin: true },
          'starter@example.com': { workspaces: ['u_starter'], finalizeWorkspaces: ['u_starter'] },
        },
      },
    });
    await hub.store.ensureWorkspaces(['u_starter']);
    await hub.store.upsertUserQuota({
      email: 'starter@example.com', workspaceId: 'u_starter', inviteId: null,
      maxCouncils: 5, creditCapUsd: 20, perCouncilCapUsd: 2, councilsUsed: 0, spendUsd: 0, createdAt: now, updatedAt: now,
    });
    await hub.store.saveUserSession({
      id: 'sess-starter', email: 'starter@example.com', name: 'Starter', picture: null,
      allowedWorkspaces: ['u_starter'], finalizeWorkspaces: ['u_starter'], isAdmin: false, authMethod: 'google',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: now,
    });
    const cookie = `ci_session=sess-starter.${createHmac('sha256', 'm16-sess-sec').update('sess-starter').digest('base64url')}`;
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    // Concurrent MCP council_start with same idempotency_key creates exactly one council
    const mcpResults = await Promise.all(Array.from({ length: 4 }, () =>
      mcpCall(base, 'owner-secret-m16', 'tools/call', {
        name: 'council_start',
        arguments: {
          title: 'Concurrent MCP Idempotent Start',
          problem: 'Ensure concurrent identical idempotency_key calls create only one council.',
          panel: 'manual', chair: 'devin-council-bot', idempotency_key: 'm16-idem-race-1',
        },
      }),
    ));
    const parsedMcp = mcpResults.map((r) => JSON.parse(r.result!.content![0].text) as { councilId: string; deduplicated: boolean });
    expect(new Set(parsedMcp.map((p) => p.councilId)).size).toBe(1);
    expect(parsedMcp.filter((p) => !p.deduplicated)).toHaveLength(1);
    expect(parsedMcp.filter((p) => p.deduplicated)).toHaveLength(3);
    expect(await hub.store.listCouncils('personal')).toHaveLength(1);

    // Concurrent HTTP POST /api/councils for starter user with same id creates 1 council & charges quota ONCE
    const httpResults = await Promise.all(Array.from({ length: 4 }, () =>
      fetch(`${base}/api/councils`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'CI-RACE-1', workspaceId: 'u_starter', title: 'Concurrent HTTP Start',
          problem: 'Ensure duplicate concurrent starts refund quota cleanly.',
          allowPaidCloudSeats: false, chairSeatId: 'chair-1',
          seats: [{ seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'manual', role: 'chair', leaseSeconds: 300 }],
        }),
      }),
    ));
    expect(httpResults.filter((r) => r.status === 201)).toHaveLength(1);
    expect(httpResults.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await hub.store.listCouncils('u_starter')).toHaveLength(1);
    expect((await hub.store.getUserQuota('starter@example.com'))?.councilsUsed).toBe(1);
  });

  it('rejects expired runner/seat leases after steer and Chair lease recovery without overwriting active state', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret-lease' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const { councilId: cid } = JSON.parse((await mcpCall(base, 'owner-secret-lease', 'tools/call', {
      name: 'council_start',
      arguments: { title: 'Lease Fencing Test', problem: 'Verify expired leases cannot post after recovery.', panel: 'manual', chair: 'devin-council-bot' },
    })).result!.content![0].text) as { councilId: string };

    const initial = (await store.getCouncil(cid))!;
    const oldProposerAsgn = initial.assignments.find((a) => a.seatId === 'claude' && a.phase === 'round1_blind')!;
    const proposerToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: cid, seatId: 'claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6',
      scopes: ['council:read', 'council:post', 'council:vendor_verified'],
    })).rawToken;

    // Expire claude's rev-1 lease and steer brief_revision 1 -> 2 (fresh rev-2 assignment & attemptId)
    oldProposerAsgn.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    await store.saveCouncil(initial, 'test.expire_proposer', 'system');
    await mcpCall(base, 'owner-secret-lease', 'tools/call', {
      name: 'council_steer', arguments: { council_id: cid, add_constraints: ['Must honor lease fencing'] },
    });
    const newProposerAsgn = (await store.getCouncil(cid))!.assignments.find((a) => a.seatId === 'claude' && a.briefRevision === 2 && a.status === 'active')!;
    expect([newProposerAsgn.id === oldProposerAsgn.id, newProposerAsgn.attemptId === oldProposerAsgn.attemptId]).toEqual([false, false]);

    // Late post using expired assignment_id + stale brief_revision=1 is rejected as stale
    const stalePost = JSON.parse((await mcpCall(base, proposerToken, 'tools/call', {
      name: 'council_post',
      arguments: { council_id: cid, assignment_id: oldProposerAsgn.id, expected_brief_revision: 1, kind: 'proposal', summary: 'Late rev-1', body: 'Stale.' },
    })).result!.content![0].text) as { accepted: boolean; stale: boolean };
    expect(stalePost).toMatchObject({ accepted: false, stale: true });
    expect((await store.getCouncil(cid))!.assignments.find((a) => a.id === newProposerAsgn.id)?.status).toBe('active');

    // Valid rev-2 post succeeds; then unseal, expire Chair lease, and recover Chair assignment
    expect(JSON.parse((await mcpCall(base, proposerToken, 'tools/call', {
      name: 'council_post',
      arguments: { council_id: cid, assignment_id: newProposerAsgn.id, expected_brief_revision: 2, kind: 'proposal', summary: 'Valid rev-2', body: 'Fresh proposal.' },
    })).result!.content![0].text)).toMatchObject({ accepted: true, stale: false });

    await mcpCall(base, 'owner-secret-lease', 'tools/call', { name: 'council_unseal', arguments: { council_id: cid } });
    const synth = (await store.getCouncil(cid))!;
    const oldChairAsgn = synth.assignments.find((a) => a.seatId === 'devin-council-bot' && a.status === 'active')!;
    oldChairAsgn.status = 'timed_out';
    oldChairAsgn.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
    synth.status = 'degraded';
    await store.saveCouncil(synth, 'test.expire_chair', 'system');

    const chairToken = (await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: null, seatId: 'devin-council-bot', vendor: 'cognition', modelId: 'devin-bot',
      scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified'],
    })).rawToken;
    const recovered = JSON.parse((await mcpCall(base, 'owner-secret-lease', 'tools/call', {
      name: 'council_recover', arguments: { council_id: cid, action: 'retry_assignment', expected_brief_revision: 2 },
    })).result!.content![0].text) as { assignmentId: string; recovered: boolean };
    expect(recovered.recovered).toBe(true);
    const recoveredChairAsgn = (await store.getCouncil(cid))!.assignments.find((a) => a.id === recovered.assignmentId)!;
    expect([recovered.assignmentId === oldChairAsgn.id, recoveredChairAsgn.attemptId === oldChairAsgn.attemptId]).toEqual([false, false]);

    // Expired Chair lease is fenced out; recovered Chair lease publishes Draft v1
    const staleChairErr = await mcpCall(base, chairToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: { council_id: cid, assignment_id: oldChairAsgn.id, expected_brief_revision: 2, expected_draft_hash: null, markdown: '## Stale', what_could_change: 'None', version_note: 'stale' },
    });
    expect(staleChairErr.error?.data?.code).toBe('CHAIR_LEASE_EXPIRED');

    const validDraft = JSON.parse((await mcpCall(base, chairToken, 'tools/call', {
      name: 'council_propose_draft',
      arguments: { council_id: cid, assignment_id: recovered.assignmentId, expected_brief_revision: 2, expected_draft_hash: null, markdown: '## Recovered Chair v1', what_could_change: 'New facts', version_note: 'v1' },
    })).result!.content![0].text) as { draft: { version: number; markdown: string } };
    expect(validDraft.draft).toMatchObject({ version: 1, markdown: '## Recovered Chair v1' });
  });

  it('parses HOSTED_WORKSPACE_DAILY_SPEND_CAP_USD safely with fallback and dailySpendCapUsd clamping', () => {
    expect(DEFAULT_WORKSPACE_DAILY_SPEND_CAP_USD).toBe(10);
    for (const bad of [undefined, '   ', 'not-a-number', 'NaN', '-5', '0', 'Infinity']) {
      expect(resolveWorkspaceDailySpendCapUsd(undefined, bad, 50)).toBe(10);
    }
    expect(resolveWorkspaceDailySpendCapUsd(undefined, '15.5', 50)).toBe(15.5);
    expect(resolveWorkspaceDailySpendCapUsd(undefined, '80', 50)).toBe(50);
    expect(resolveWorkspaceDailySpendCapUsd(undefined, undefined, 4)).toBe(4);
    expect(resolveWorkspaceDailySpendCapUsd(undefined, '12', 0)).toBe(0);
    expect(resolveWorkspaceDailySpendCapUsd(7.5, '20', 50)).toBe(7.5);

    const store = new MemoryCouncilStore();
    process.env.HOSTED_WORKSPACE_DAILY_SPEND_CAP_USD = '14.25';
    expect(new HostedCloudSeatRunner(store, () => undefined, { dailySpendCapUsd: 50 }).getWorkspaceDailySpendCapUsd()).toBe(14.25);
    process.env.HOSTED_WORKSPACE_DAILY_SPEND_CAP_USD = '-12';
    expect(new HostedCloudSeatRunner(store, () => undefined, { dailySpendCapUsd: 50 }).getWorkspaceDailySpendCapUsd()).toBe(10);
    process.env.HOSTED_WORKSPACE_DAILY_SPEND_CAP_USD = '25';
    expect(new HostedCloudSeatRunner(store, () => undefined, { dailySpendCapUsd: 8 }).getWorkspaceDailySpendCapUsd()).toBe(8);
  });
});
