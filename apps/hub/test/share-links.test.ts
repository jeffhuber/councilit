import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { acceptDraft, closeBlindRound, createCouncil, proposeDraft, submitContribution } from '@councilit/shared';
import { hashToken } from '../src/auth.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Expiring Read-Only Brief Share Links', () => {
  let hub: HubInstance | null = null;
  let mockProfile = { email: 'jeff@example.com', name: 'Jeff' };
  const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (url.includes('openidconnect.googleapis.com/v1/userinfo')) return new Response(JSON.stringify({ ...mockProfile, email_verified: true }), { status: 200 });
    return new Response('not found', { status: 404 });
  };

  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  async function startHub() {
    const store = new MemoryCouncilStore();
    hub = createHubApp({
      store, publicBaseUrl: 'http://localhost', ownerAdminKey: 'owner-secret',
      googleAuth: { clientId: 'cid', clientSecret: 'csec', fetchImpl: mockFetch, userWorkspaces: { 'jeff@example.com': { workspaces: ['personal', 'family', 'triatomic'], isAdmin: true }, 'angel@example.com': ['angel', 'family'] } },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    return { baseUrl: `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`, store };
  }

  async function signIn(baseUrl: string, email: string, name: string): Promise<string> {
    mockProfile = { email, name };
    const start = await fetch(`${baseUrl}/auth/google/start`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await fetch(`${baseUrl}/auth/google/callback?code=c&state=${state}`, { headers: { Cookie: start.headers.get('set-cookie')!.split(';')[0] }, redirect: 'manual' });
    return cb.headers.getSetCookie().find((c) => c.startsWith('ci_session='))?.split(';')[0] ?? '';
  }

  function buildCouncil(opts: { id: string; workspaceId?: 'personal' | 'family' | 'angel'; dataClass?: 'public' | 'personal_nonsensitive' | 'confidential'; sealedOnly?: boolean; projectId?: string | null }) {
    const council = createCouncil({
      id: opts.id, workspaceId: opts.workspaceId ?? 'personal', projectId: opts.projectId ?? null,
      dataClass: opts.dataClass ?? 'personal_nonsensitive', title: 'Tabletop Robot Selection',
      problem: 'Choose a dual-arm tabletop robot under $12,000.', constraints: ['Budget <= $12,000'], chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
        { seatId: 'seat-claude', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer' },
        { seatId: 'seat-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
      ],
    });
    council.attachments = [{ id: 'att_secret', filename: 'PRIVATE_TERM_SHEET.pdf', mimeType: 'application/pdf', sizeBytes: 2048, sha256: 'abc', exifStripped: false, createdAt: council.createdAt }];
    submitContribution(council, {
      seatId: 'seat-claude', expectedBriefRevision: 1, kind: 'proposal', summary: 'Pick I2RT YAM.', body: 'SECRET_BLIND_PROPOSAL_BODY',
      findings: opts.sealedOnly ? [{ severity: 'P1', summary: 'SECRET_SEALED_FINDING', evidence: 'sealed', proposedFix: 'hide', citedUrls: [] }] : [],
    });
    if (opts.sealedOnly) return council;
    submitContribution(council, { seatId: 'seat-openai', expectedBriefRevision: 1, kind: 'proposal', summary: 'Pick I2RT YAM.', body: 'OpenAI proposal body.' });
    if (council.status === 'round1_blind') closeBlindRound(council);
    const draft = proposeDraft(council, { chairSeatId: 'hub-chair', expectedBriefRevision: 1, markdown: '### Recommendation\n\nBuy **2x I2RT YAM**.', whatCouldChange: 'Lead times exceeding 8 weeks.', versionNote: 'Initial draft' });
    acceptDraft(council, 'jeff@example.com', draft.draftHash, undefined, { actorName: 'Jeff' });
    council.handoffTrace.push({ id: 'tr_err', councilId: council.id, seatId: 'jeff@example.com', round: 1, stage: 'skipped', detail: 'INTERNAL_PROVIDER_API_ERROR_401', createdAt: council.updatedAt });
    return council;
  }

  it('supports create, list, public read, md/pdf exports, and revoke with privacy and header invariants', async () => {
    const { baseUrl, store } = await startHub();
    const now = new Date().toISOString();
    await store.createProject({ id: 'prj_robo', workspaceId: 'personal', name: 'Robotics Lab', description: '', color: 'stone', icon: 'folder', defaultContext: '', defaultConstraints: [], createdAt: now, updatedAt: now });
    const council = buildCouncil({ id: 'CI-SHARE-1', projectId: 'prj_robo' });
    await store.saveCouncil(council);

    expect((await fetch(`${baseUrl}/api/councils/${council.id}/share-links`, { method: 'POST' })).status).toBe(401);

    const createRes = await fetch(`${baseUrl}/api/councils/${council.id}/share-links`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) });
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('cache-control')).toBe('no-store');
    const created = (await createRes.json()) as { id: string; councilId: string; mode: string; url: string; expiresAt: string; createdAt: string };
    expect(created.mode).toBe('executive');
    expect(created.url).toMatch(/\/s\/ci_share_[A-Za-z0-9_-]{32}$/);
    const rawToken = created.url.split('/s/')[1]!;
    expect(Date.parse(created.expiresAt) - Date.parse(created.createdAt)).toBe(168 * 3_600_000);

    // List active links never exposes tokenHash or raw token
    const listRes = await fetch(`${baseUrl}/api/councils/${council.id}/share-links`, { headers: adminHeaders });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain('tokenHash');
    expect(listText).not.toContain(rawToken);
    expect(listText).not.toContain(hashToken(rawToken));
    expect((JSON.parse(listText) as { links: Array<{ id: string; mode: string }> }).links).toMatchObject([{ id: created.id, mode: 'executive' }]);
    // Public read returns sanitized brief + strict headers
    const readRes = await fetch(`${baseUrl}/api/share/${rawToken}`);
    expect([readRes.status, readRes.headers.get('cache-control'), readRes.headers.get('x-robots-tag'), readRes.headers.get('referrer-policy')])
      .toEqual([200, 'no-store', 'noindex, nofollow', 'no-referrer']);
    const payload = (await readRes.json()) as Record<string, unknown>;
    expect(payload).toMatchObject({ councilId: council.id, title: council.title, status: 'accepted', mode: 'executive', draftVersion: 1, whatCouldChange: 'Lead times exceeding 8 weeks.' });
    const md = String(payload.readoutMarkdown);
    expect(md).toContain('personal / Robotics Lab');
    expect(md).toContain('Buy **2x I2RT YAM**');
    expect(md).not.toContain('jeff@example.com');
    expect(md).not.toContain('PRIVATE_TERM_SHEET.pdf');
    // Public .md, .pdf exports, and /s/:token HTML view + dossier redaction
    const mdRes = await fetch(`${baseUrl}/api/share/${rawToken}/export.md`);
    expect([mdRes.status, mdRes.headers.get('x-robots-tag'), mdRes.headers.get('cache-control'), mdRes.headers.get('content-disposition')])
      .toEqual([200, 'noindex, nofollow', 'no-store', 'attachment; filename="ci-share-1-executive.md"']);
    const mdText = await mdRes.text();
    expect(mdText).toContain('Tabletop Robot Selection');
    expect(mdText).not.toContain('jeff@example.com');
    const pdfRes = await fetch(`${baseUrl}/api/share/${rawToken}/export.pdf`);
    expect([pdfRes.status, pdfRes.headers.get('x-robots-tag'), pdfRes.headers.get('content-disposition')])
      .toEqual([200, 'noindex, nofollow', 'attachment; filename="ci-share-1-executive.pdf"']);
    expect(pdfRes.headers.get('content-type')).toContain('application/pdf');
    expect(Buffer.from(await pdfRes.arrayBuffer()).subarray(0, 5).toString('ascii')).toBe('%PDF-');
    const pageRes = await fetch(`${baseUrl}/s/${rawToken}`);
    expect([pageRes.status, pageRes.headers.get('x-robots-tag'), pageRes.headers.get('referrer-policy')])
      .toEqual([200, 'noindex, nofollow', 'no-referrer']);
    const pageHtml = await pageRes.text();
    if (pageHtml.includes('<div id="root">')) {
      expect(pageHtml).toContain('Council It');
      expect(pageRes.headers.get('content-security-policy')).toContain("script-src 'self'");
    } else {
      expect(pageHtml).toContain('Tabletop Robot Selection');
    }
    expect(pageHtml).not.toContain('jeff@example.com');
    const dossierRes = await fetch(`${baseUrl}/api/councils/${council.id}/share-links`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ mode: 'dossier', ttlHours: 4 }) });
    const dossierTok = ((await dossierRes.json()) as { url: string }).url.split('/s/')[1]!;
    const dossierMd = ((await (await fetch(`${baseUrl}/api/share/${dossierTok}`)).json()) as { readoutMarkdown: string }).readoutMarkdown;
    expect(dossierMd).toContain('Independent Round 1 Proposals');
    expect(dossierMd).not.toContain('INTERNAL_PROVIDER_API_ERROR_401');
    expect(dossierMd).not.toContain('jeff@example.com');
    // Revoke link -> immediate 404 on public read + /s/:token + second delete returns 404
    expect((await fetch(`${baseUrl}/api/councils/${council.id}/share-links/${created.id}`, { method: 'DELETE', headers: adminHeaders })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/councils/${council.id}/share-links/${created.id}`, { method: 'DELETE', headers: adminHeaders })).status).toBe(404);
    expect((await fetch(`${baseUrl}/s/${rawToken}`)).status).toBe(404);
    const afterRevoke = await fetch(`${baseUrl}/api/share/${rawToken}`);
    expect([afterRevoke.status, afterRevoke.headers.get('x-robots-tag')]).toEqual([404, 'noindex, nofollow']);
    expect(await afterRevoke.json()).toEqual({ error: 'share_link_not_found_or_expired' });
  });

  it('validates mode & TTL bounds, enforces expiry, and never leaks sealed Round 1 proposals', async () => {
    const { baseUrl, store } = await startHub();
    const sealed = buildCouncil({ id: 'CI-SEALED-1', sealedOnly: true });
    await store.saveCouncil(sealed);

    for (const badBody of [{ mode: 'raw' }, { ttlHours: 0 }, { ttlHours: -5 }, { ttlHours: 1.5 }, { ttlHours: 721 }, { ttlHours: '24' }]) {
      expect((await fetch(`${baseUrl}/api/councils/${sealed.id}/share-links`, { method: 'POST', headers: adminHeaders, body: JSON.stringify(badBody) })).status).toBe(400);
    }

    const res = await fetch(`${baseUrl}/api/councils/${sealed.id}/share-links`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ mode: 'dossier', ttlHours: 24 }) });
    expect(res.status).toBe(201);
    const token = ((await res.json()) as { url: string }).url.split('/s/')[1]!;
    const readBody = (await (await fetch(`${baseUrl}/api/share/${token}`)).json()) as { readoutMarkdown: string };
    expect(readBody.readoutMarkdown).not.toContain('SECRET_BLIND_PROPOSAL_BODY');
    expect(readBody.readoutMarkdown).not.toContain('SECRET_SEALED_FINDING');
    expect(readBody.readoutMarkdown).toContain('server-sealed');

    const expiredRaw = 'ci_share_expired_token_12345678901234567890';
    await store.saveShareLink({ id: 'shr_expired', tokenHash: hashToken(expiredRaw), councilId: sealed.id, workspaceId: sealed.workspaceId, mode: 'executive', createdBy: 'owner', expiresAt: new Date(Date.now() - 10_000).toISOString(), revokedAt: null, createdAt: new Date(Date.now() - 20_000).toISOString() });
    expect((await fetch(`${baseUrl}/api/share/${expiredRaw}`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/share/not-a-valid-prefix`)).status).toBe(404);
    const active = (await (await fetch(`${baseUrl}/api/councils/${sealed.id}/share-links`, { headers: adminHeaders })).json()) as { links: Array<{ id: string }> };
    expect(active.links.map((l) => l.id)).not.toContain('shr_expired');
  });

  it('fails closed on confidential councils (create and read) and enforces cross-workspace ACLs', async () => {
    const { baseUrl, store } = await startHub();
    const conf = buildCouncil({ id: 'CI-CONF-1', dataClass: 'confidential' });
    const std = buildCouncil({ id: 'CI-STD-1', dataClass: 'personal_nonsensitive', workspaceId: 'personal' });
    await store.saveCouncil(conf);
    await store.saveCouncil(std);

    const confCreate = await fetch(`${baseUrl}/api/councils/${conf.id}/share-links`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ mode: 'executive', ttlHours: 12 }) });
    expect(confCreate.status).toBe(403);
    expect(await confCreate.json()).toEqual({ error: 'confidential_council_not_shareable', message: 'Confidential councils cannot be shared via public links.' });

    const angelCookie = await signIn(baseUrl, 'angel@example.com', 'Angel');
    expect((await fetch(`${baseUrl}/api/councils/${std.id}/share-links`, { method: 'POST', headers: { Cookie: angelCookie, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/councils/${std.id}/share-links`, { headers: { Cookie: angelCookie } })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/councils/${std.id}/share-links/shr_any`, { method: 'DELETE', headers: { Cookie: angelCookie } })).status).toBe(403);

    const minted = (await (await fetch(`${baseUrl}/api/councils/${std.id}/share-links`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ mode: 'executive', ttlHours: 12 }) })).json()) as { url: string };
    const tok = minted.url.split('/s/')[1]!;
    expect((await fetch(`${baseUrl}/api/share/${tok}`)).status).toBe(200);

    const updated = (await store.getCouncil(std.id))!;
    updated.dataClass = 'confidential';
    await store.saveCouncil(updated);
    expect((await fetch(`${baseUrl}/api/share/${tok}`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/share/${tok}/export.md`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/share/${tok}/export.pdf`)).status).toBe(404);
  });
});
