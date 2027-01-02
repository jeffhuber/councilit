import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil, type Council, type CouncilStatus, type WorkspaceId } from '@councilit/shared';
import { computeBetaFunnel } from '../src/funnel.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import type { BetaInviteRecord, UserQuotaRecord } from '../src/store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW = Date.parse('2026-06-30T12:00:00.000Z');
const isoAt = (ms: number) => new Date(ms).toISOString();

const makeInvite = (id: string, usedCount: number, maxUses: number, opts?: { expiresAt?: string | null; revokedAt?: string | null }): BetaInviteRecord => ({
  id, codeHash: `h_${id}`, label: id, maxUses, usedCount, maxCouncils: 20, creditCapUsd: 20, perCouncilCapUsd: 2,
  createdBy: 'owner@example.com', expiresAt: opts?.expiresAt ?? null, revokedAt: opts?.revokedAt ?? null, createdAt: isoAt(BASE_NOW - 20 * DAY_MS),
});

const makeQuota = (email: string, workspaceId: WorkspaceId | null, spendUsd = 0.5, creditCapUsd = 20): UserQuotaRecord => ({
  email, workspaceId, inviteId: 'inv_wave1', maxCouncils: 20, creditCapUsd, perCouncilCapUsd: 2,
  councilsUsed: 1, spendUsd, createdAt: isoAt(BASE_NOW - 20 * DAY_MS), updatedAt: isoAt(BASE_NOW - 20 * DAY_MS),
});

function makeCouncil(opts: {
  id: string; workspaceId: WorkspaceId; createdAtMs: number; draftAtMs?: number | null;
  status?: CouncilStatus; title?: string; problem?: string; draftMarkdown?: string;
}): Council {
  const c = createCouncil({
    id: opts.id, workspaceId: opts.workspaceId,
    title: opts.title ?? `Secret Title ${opts.id}`,
    problem: opts.problem ?? `Confidential prompt details for ${opts.id}`,
    chairSeatId: 'chair',
    seats: [{ seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' }],
  });
  c.createdAt = isoAt(opts.createdAtMs);
  c.updatedAt = isoAt(opts.draftAtMs ?? opts.createdAtMs);
  c.status = opts.status ?? (opts.draftAtMs ? 'ready_to_accept' : 'round1_blind');
  if (opts.draftAtMs != null) {
    c.drafts = [{
      version: 1, councilId: c.id, briefRevision: 1, chairSeatId: 'chair',
      markdown: opts.draftMarkdown ?? `Private draft markdown for ${opts.id}`,
      whatCouldChange: 'New data', versionNote: 'v1', draftHash: `hash_${opts.id}`,
      dispositions: [], createdAt: isoAt(opts.draftAtMs),
    }];
  }
  return c;
}

describe('M16.2a — Beta Funnel Metrics Engine & Owner-Only Admin API', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('separates external vs internal cohorts, distinguishes starts vs completions, and guards immature repeat windows', () => {
    const invites: BetaInviteRecord[] = [
      makeInvite('inv_active', 6, 10, { expiresAt: isoAt(BASE_NOW + 5 * DAY_MS) }),
      makeInvite('inv_expired', 1, 5, { expiresAt: isoAt(BASE_NOW - DAY_MS) }),
      makeInvite('inv_revoked', 0, 5, { revokedAt: isoAt(BASE_NOW - DAY_MS) }),
      makeInvite('inv_exhausted', 1, 1),
    ];
    const quotas: UserQuotaRecord[] = [
      makeQuota('owner@example.com', 'u_admin_ws', 9.99, 50),
      makeQuota('u1@beta.test', 'u_ext1', 1.25, 20),
      makeQuota('u2@beta.test', 'u_ext2', 0.75, 20),
      makeQuota('u3@beta.test', 'u_ext3', 0.50, 20),
      makeQuota('u4@beta.test', 'u_ext4', 0.25, 20),
      makeQuota('u5@beta.test', 'u_ext5', 0.25, 20),
      makeQuota('u6@beta.test', 'u_ext6', 0.00, 20),
    ];
    const councils: Council[] = [
      makeCouncil({ id: 'int-1', workspaceId: 'personal', createdAtMs: BASE_NOW - 20 * DAY_MS, draftAtMs: BASE_NOW - 20 * DAY_MS, status: 'accepted' }),
      makeCouncil({ id: 'int-2', workspaceId: 'u_admin_ws', createdAtMs: BASE_NOW - 18 * DAY_MS, draftAtMs: BASE_NOW - 18 * DAY_MS, status: 'accepted' }),
      makeCouncil({ id: 'int-3', workspaceId: 'u_admin_ws', createdAtMs: BASE_NOW - 17 * DAY_MS, draftAtMs: BASE_NOW - 17 * DAY_MS, status: 'ready_to_accept' }),
      makeCouncil({ id: 'e1-1', workspaceId: 'u_ext1', createdAtMs: BASE_NOW - 20 * DAY_MS, draftAtMs: BASE_NOW - 20 * DAY_MS + 1000, status: 'accepted' }),
      makeCouncil({ id: 'e1-2', workspaceId: 'u_ext1', createdAtMs: BASE_NOW - 17 * DAY_MS, draftAtMs: BASE_NOW - 17 * DAY_MS + 1000, status: 'needs_preference' }),
      makeCouncil({ id: 'e2-1', workspaceId: 'u_ext2', createdAtMs: BASE_NOW - 20 * DAY_MS, draftAtMs: BASE_NOW - 20 * DAY_MS + 1000, status: 'needs_evidence' }),
      makeCouncil({ id: 'e2-2', workspaceId: 'u_ext2', createdAtMs: BASE_NOW - 18 * DAY_MS, draftAtMs: null, status: 'degraded' }),
      makeCouncil({ id: 'e3-1', workspaceId: 'u_ext3', createdAtMs: BASE_NOW - 20 * DAY_MS, draftAtMs: BASE_NOW - 20 * DAY_MS + 1000, status: 'accepted' }),
      makeCouncil({ id: 'e3-2', workspaceId: 'u_ext3', createdAtMs: BASE_NOW - 10 * DAY_MS, draftAtMs: BASE_NOW - 10 * DAY_MS + 1000, status: 'ready_to_accept' }),
      makeCouncil({ id: 'e4-0', workspaceId: 'u_ext4', createdAtMs: BASE_NOW - 30 * DAY_MS, draftAtMs: null, status: 'killed' }),
      makeCouncil({ id: 'e4-1', workspaceId: 'u_ext4', createdAtMs: BASE_NOW - 18 * DAY_MS, draftAtMs: BASE_NOW - 18 * DAY_MS + 1000, status: 'ready_to_accept' }),
      makeCouncil({ id: 'e5-1', workspaceId: 'u_ext5', createdAtMs: BASE_NOW - 10 * DAY_MS, draftAtMs: BASE_NOW - 10 * DAY_MS + 1000, status: 'round1_blind' }),
    ];

    const res = computeBetaFunnel({
      invites, quotas, councils, globalHostedSpendLast24hUsd: 4.25, adminEmails: ['OWNER@example.com'], nowMs: BASE_NOW,
    });
    expect(res.external).toMatchObject({
      invitesCreated: 4, activeInvites: 1, inviteRedemptions: 8,
      signedInUsers: 6, startedFirstCouncil: 5, deliveredFirstDraft: 5, acceptedFirstCouncil: 2, activationRatePct: 83.3,
      outcomes: { totalCouncils: 9, accepted: 2, needsPreference: 1, needsEvidence: 1, degraded: 1, inProgress: 3 },
      repeat7d: { windowDays: 7, eligibleUsers: 5, immatureUsers: 0, startedSecond: 2, completedSecond: 1, completionRatePct: 20 },
      repeat14d: { windowDays: 14, eligibleUsers: 4, immatureUsers: 1, startedSecond: 3, completedSecond: 2, completionRatePct: 50, targetPct: 30, status: 'inconclusive' },
      spend: { totalExternalSpendUsd: 3, totalExternalCreditCapUsd: 120, avgSpendPerActivatedUserUsd: 0.6, globalHostedSpendLast24hUsd: 4.25 },
    });
    expect(res.internal).toEqual({ workspaces: 2, totalCouncils: 3, acceptedCouncils: 2 });

    const q7 = makeQuota('u7@beta.test', 'u_ext7', 0.1, 20);
    const c7 = makeCouncil({ id: 'e7-1', workspaceId: 'u_ext7', createdAtMs: BASE_NOW - 16 * DAY_MS, draftAtMs: BASE_NOW - 16 * DAY_MS + 1000 });
    expect(computeBetaFunnel({ invites: [], quotas: [...quotas, q7], councils: [...councils, c7], globalHostedSpendLast24hUsd: 0, adminEmails: ['owner@example.com'], nowMs: BASE_NOW }).external.repeat14d)
      .toMatchObject({ eligibleUsers: 5, completedSecond: 2, completionRatePct: 40, status: 'on_track' });

    const extraQ = [q7, makeQuota('u8@beta.test', 'u_ext8', 0, 20), makeQuota('u9@beta.test', 'u_ext9', 0, 20)];
    const extraC = [c7, makeCouncil({ id: 'e8-1', workspaceId: 'u_ext8', createdAtMs: BASE_NOW - 16 * DAY_MS, draftAtMs: BASE_NOW - 16 * DAY_MS + 1000 }), makeCouncil({ id: 'e9-1', workspaceId: 'u_ext9', createdAtMs: BASE_NOW - 16 * DAY_MS, draftAtMs: BASE_NOW - 16 * DAY_MS + 1000 })];
    expect(computeBetaFunnel({ invites: [], quotas: [...quotas, ...extraQ], councils: [...councils, ...extraC], globalHostedSpendLast24hUsd: 0, adminEmails: ['owner@example.com'], nowMs: BASE_NOW }).external.repeat14d)
      .toMatchObject({ eligibleUsers: 7, completedSecond: 2, completionRatePct: 28.6, status: 'below_target' });
  });

  it('enforces Hub-owner-only auth on GET /api/admin/funnel and leaks zero PII or council content', async () => {
    hub = createHubApp({
      ownerAdminKey: 'owner-funnel-secret', publicBaseUrl: 'http://127.0.0.1:0',
      googleAuth: {
        clientId: 'cid', clientSecret: 'csec', sessionSecret: 'funnel-sess-sec', signupMode: 'invite_only',
        userWorkspaces: { 'owner@example.com': { workspaces: ['personal'], isAdmin: true } },
      },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    expect((await fetch(`${base}/api/admin/funnel`)).status).toBe(401);

    const nowIso = new Date().toISOString();
    await hub.store.upsertUserAccess({
      email: 'alice.secret@example.com', displayName: 'Alice', allowedWorkspaces: ['u_alice123456'],
      finalizeWorkspaces: ['u_alice123456'], isAdmin: false, createdAt: nowIso, updatedAt: nowIso,
    });
    await hub.store.upsertUserQuota(makeQuota('alice.secret@example.com', 'u_alice123456', 1.5, 20));
    await hub.store.saveUserSession({
      id: 'sess-alice', email: 'alice.secret@example.com', name: 'Alice', picture: null,
      allowedWorkspaces: ['u_alice123456'], finalizeWorkspaces: ['u_alice123456'], isAdmin: false,
      authMethod: 'google', expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: nowIso,
    });
    const aliceCookie = `ci_session=sess-alice.${createHmac('sha256', 'funnel-sess-sec').update('sess-alice').digest('base64url')}`;
    const nonAdminRes = await fetch(`${base}/api/admin/funnel`, { headers: { Cookie: aliceCookie } });
    expect(nonAdminRes.status).toBe(403);
    expect(await nonAdminRes.json()).toEqual({ error: 'admin_required' });

    const sensitiveTitle = 'ULTRA_SECRET_MERGER_TITLE_991', sensitiveDraft = 'TOP_SECRET_DRAFT_MARKDOWN_XYZ';
    await hub.store.createCouncilIfAbsent(makeCouncil({
      id: 'c-alice-1', workspaceId: 'u_alice123456', createdAtMs: Date.now() - 2 * DAY_MS,
      draftAtMs: Date.now() - 2 * DAY_MS + 1000, status: 'accepted',
      title: sensitiveTitle, problem: 'Confidential acquisition strategy', draftMarkdown: sensitiveDraft,
    }));
    await hub.store.createCouncilIfAbsent(makeCouncil({
      id: 'c-owner-1', workspaceId: 'personal', createdAtMs: Date.now() - DAY_MS,
      draftAtMs: Date.now() - DAY_MS + 1000, status: 'accepted', title: 'Owner Internal Test',
    }));
    await hub.store.recordHostedSpend({ workspaceId: 'u_alice123456', councilId: 'c-alice-1', costUsd: 0.42 });

    const ownerRes = await fetch(`${base}/api/admin/funnel`, { headers: { Authorization: 'Bearer owner-funnel-secret' } });
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.headers.get('cache-control')).toBe('no-store');
    const rawText = await ownerRes.text();
    for (const secret of ['alice.secret@example.com', 'owner@example.com', sensitiveTitle, sensitiveDraft, 'Confidential acquisition strategy', 'Owner Internal Test']) {
      expect(rawText).not.toContain(secret);
    }
    const body = JSON.parse(rawText) as { ok: boolean; generatedAt: string; funnel: ReturnType<typeof computeBetaFunnel> };
    expect(body.ok).toBe(true);
    expect(Date.parse(body.generatedAt)).toBeGreaterThan(0);
    expect(body.funnel.external).toMatchObject({ signedInUsers: 1, deliveredFirstDraft: 1, acceptedFirstCouncil: 1 });
    expect(body.funnel.external.repeat14d.status).toBe('inconclusive');
    expect(body.funnel.external.spend.globalHostedSpendLast24hUsd).toBe(0.42);
    expect(body.funnel.internal).toEqual({ workspaces: 1, totalCouncils: 1, acceptedCouncils: 1 });
  });
});
