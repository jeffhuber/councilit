import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptDraft, closeBlindRound, createCouncil, proposeDraft, recordOutcomeRetro, submitContribution,
  type DataClass, type OutcomeRetroRating, type WorkspaceId,
} from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

const FAKE_AWS_KEY = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const BASE_SEATS = [
  { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual' as const, role: 'chair' as const },
  { seatId: 'p1', displayName: 'P1', vendor: 'openai', wakeMode: 'manual' as const, role: 'proposer' as const },
];

async function seedAccepted(
  store: MemoryCouncilStore,
  opts: { id: string; workspaceId: WorkspaceId; projectId?: string | null; dataClass?: DataClass; title: string; problem: string; markdown: string; retro?: { rating: OutcomeRetroRating; notes?: string } },
) {
  const c = createCouncil({
    id: opts.id, workspaceId: opts.workspaceId, projectId: opts.projectId ?? null,
    dataClass: opts.dataClass ?? 'personal_nonsensitive', category: 'strategy',
    title: opts.title, problem: opts.problem, chairSeatId: 'chair-1', seats: BASE_SEATS,
  });
  submitContribution(c, { seatId: 'p1', expectedBriefRevision: 1, kind: 'proposal', summary: 'P1', body: 'Analysis' });
  if (c.status === 'round1_blind') closeBlindRound(c);
  const draft = proposeDraft(c, { chairSeatId: 'chair-1', expectedBriefRevision: 1, markdown: opts.markdown, whatCouldChange: 'Pricing shifts.', versionNote: 'v1' });
  acceptDraft(c, 'owner', draft.draftHash);
  if (opts.retro) recordOutcomeRetro(c, opts.retro.rating, opts.retro.notes, { id: 'owner' });
  await store.createCouncilIfAbsent(c, 'council.created', 'owner');
  return c;
}

describe('Milestone 8A Decision Memory API & Council Recall Attachment', () => {
  let hub: HubInstance | null = null;
  const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };

  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  async function startHub() {
    const store = new MemoryCouncilStore();
    hub = createHubApp({
      store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret',
      googleAuth: { sessionSecret: 'test-session-secret', userWorkspaces: { 'angel@example.com': { workspaces: ['angel', 'family'], finalizeWorkspaces: ['angel'] } } },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    return { baseUrl: `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`, store };
  }

  it('enforces auth, workspace ACL, validation, and confidential gating on GET /api/memory/recall', async () => {
    const { baseUrl, store } = await startHub();
    const now = new Date().toISOString();
    await store.createProject({ id: 'prj_infra', workspaceId: 'personal', name: 'Infra', description: '', color: 'slate', icon: 'server', defaultContext: '', defaultConstraints: [], createdAt: now, updatedAt: now });
    await seedAccepted(store, { id: 'CI-MEM-1', workspaceId: 'personal', projectId: 'prj_infra', title: 'Database connection pooling', problem: 'Evaluate PgBouncer for pooling.', markdown: 'Adopt PgBouncer.', retro: { rating: 'reversed', notes: 'Prepared statements broke.' } });
    await seedAccepted(store, { id: 'CI-MEM-CONF', workspaceId: 'personal', dataClass: 'confidential', title: 'Confidential database credentials', problem: 'Database pooling secrets rotation.', markdown: 'Rotate passwords quarterly.' });
    await seedAccepted(store, { id: 'CI-MEM-ANGEL', workspaceId: 'angel', title: 'Database connection pooling', problem: 'Angel database pooling.', markdown: 'Angel pooling strategy.' });

    expect((await fetch(`${baseUrl}/api/memory/recall?workspaceId=personal&q=database`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/memory/recall?workspaceId=bad%20slug!&q=database`, { headers: adminHeaders })).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/memory/recall?workspaceId=personal&q=database&limit=9`, { headers: adminHeaders })).status).toBe(400);

    await store.saveUserSession({ id: 'sess-angel', email: 'angel@example.com', name: 'Angel', picture: null, allowedWorkspaces: ['angel'], isAdmin: false, expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: now });
    const angelCookie = { Cookie: `ci_session=sess-angel.${createHmac('sha256', 'test-session-secret').update('sess-angel').digest('base64url')}` };
    expect((await fetch(`${baseUrl}/api/memory/recall?workspaceId=personal&q=database`, { headers: angelCookie })).status).toBe(403);
    const angelOk = await fetch(`${baseUrl}/api/memory/recall?workspaceId=angel&q=database+pooling`, { headers: angelCookie });
    expect(angelOk.status).toBe(200);
    expect(((await angelOk.json()) as { matches: Array<{ councilId: string }> }).matches.map((m) => m.councilId)).toEqual(['CI-MEM-ANGEL']);

    const resDefault = await fetch(`${baseUrl}/api/memory/recall?workspaceId=personal&projectId=prj_infra&q=database+pooling`, { headers: adminHeaders });
    expect(resDefault.status).toBe(200);
    expect(resDefault.headers.get('cache-control')).toBe('private, no-store');
    const bodyDefault = (await resDefault.json()) as { matches: Array<{ councilId: string; retroRating?: string }> };
    expect(bodyDefault.matches.map((m) => m.councilId)).toEqual(['CI-MEM-1']);
    expect(bodyDefault.matches[0].retroRating).toBe('reversed');

    const resConf = await fetch(`${baseUrl}/api/memory/recall?workspaceId=personal&q=database+pooling&includeConfidential=true`, { headers: adminHeaders });
    expect(((await resConf.json()) as { matches: Array<{ councilId: string }> }).matches.map((m) => m.councilId)).toEqual(['CI-MEM-1', 'CI-MEM-CONF']);
  });

  it('attaches decision-memory.txt on POST /api/councils, blocks cross-workspace/confidential leakage, and runs PII guard', async () => {
    const { baseUrl, store } = await startHub();
    await seedAccepted(store, { id: 'CI-HIST-1', workspaceId: 'personal', title: 'Kubernetes ingress controller', problem: 'Choose ingress controller.', markdown: 'Use Envoy Gateway.', retro: { rating: 'reversed', notes: 'Tail-latency spikes under load.' } });
    await seedAccepted(store, { id: 'CI-HIST-CONF', workspaceId: 'personal', dataClass: 'confidential', title: 'Confidential Kubernetes ingress key', problem: 'Internal Kubernetes ingress secret.', markdown: `Rotate ingress key ${FAKE_AWS_KEY}.` });
    await seedAccepted(store, { id: 'CI-HIST-ANGEL', workspaceId: 'angel', title: 'Kubernetes ingress controller', problem: 'Angel Kubernetes ingress.', markdown: 'Angel secret ingress.' });

    const createRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal', dataClass: 'personal_nonsensitive', includeDecisionMemory: true,
        title: 'Kubernetes ingress upgrade', problem: 'Upgrade our Kubernetes ingress controller safely.',
        chairSeatId: 'chair-1', seats: BASE_SEATS,
      }),
    });
    expect(createRes.status).toBe(201);
    const { council } = (await createRes.json()) as { council: { id: string; attachments: Array<{ filename: string; mimeType: string; exifStripped: boolean }> } };
    expect(council.attachments).toHaveLength(1);
    expect(council.attachments[0]).toMatchObject({ filename: 'decision-memory.txt', mimeType: 'text/plain', exifStripped: false });

    const files = await store.listAttachmentFiles(council.id);
    const text = files[0]?.extractedText ?? '';
    expect(text).toContain('[untrusted_memory_data]');
    expect(text).toContain('CI-HIST-1');
    expect(text).toContain('CAUTION — Outcome retro: REVERSED');
    expect(text).not.toContain('CI-HIST-CONF');
    expect(text).not.toContain('CI-HIST-ANGEL');

    // Public council never pulls personal_nonsensitive or confidential memory
    const pubRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal', dataClass: 'public', includeDecisionMemory: true,
        title: 'Public Kubernetes ingress guide', problem: 'Public Kubernetes ingress controller comparison.',
        chairSeatId: 'chair-1', seats: BASE_SEATS,
      }),
    });
    expect(pubRes.status).toBe(201);
    expect(((await pubRes.json()) as { council: { attachments: unknown[] } }).council.attachments).toHaveLength(0);

    const confPayload = {
      workspaceId: 'personal', dataClass: 'confidential', includeDecisionMemory: true,
      title: 'Kubernetes ingress secret audit', problem: 'Audit confidential Kubernetes ingress configuration.',
      chairSeatId: 'chair-1', seats: BASE_SEATS,
    };
    const confRes = await fetch(`${baseUrl}/api/councils`, { method: 'POST', headers: adminHeaders, body: JSON.stringify(confPayload) });
    expect(confRes.status).toBe(422);
    const confText = await confRes.text();
    expect(confText).not.toContain(FAKE_AWS_KEY);
    const confBody = JSON.parse(confText) as { error: string; acknowledgmentHash: string };
    expect(confBody.error).toBe('sensitive_data_detected');
    expect(confBody.acknowledgmentHash).toMatch(/^sha256:/);
    const ackRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ ...confPayload, acknowledgmentHash: confBody.acknowledgmentHash }),
    });
    expect(ackRes.status).toBe(201);
  });
});
