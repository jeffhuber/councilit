import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCouncil, proposeDraft, submitContribution } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { buildSlackCouncilBlocks, parseSlackCouncilCommand, postSlackResponseUrl, verifySlackSignature } from '../src/slack.js';
import { MemoryCouncilStore } from '../src/store.js';

const SIGNING_SECRET = 'test-slack-signing-secret-32bytes';
const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'api03-ABCDEF1234567890abcdef1234567890'].join('-');

function signSlack(rawBody: string, opts: { ts?: number | string; secret?: string; sig?: string } = {}) {
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000)), secret = opts.secret ?? SIGNING_SECRET;
  const sig = opts.sig ?? `v0=${createHmac('sha256', secret).update(`v0:${ts}:${rawBody}`, 'utf8').digest('hex')}`;
  return { 'Content-Type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig };
}

describe('Milestone 8B: Native Slack /council & Interactive Block Kit', () => {
  const hubs: HubInstance[] = [];
  afterEach(async () => { while (hubs.length > 0) await hubs.pop()!.close(); });
  const listen = async (hub: HubInstance) => {
    hubs.push(hub);
    await new Promise<void>((r) => hub.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  };

  it('verifies Slack v0 HMAC signatures fail-closed, parses flags, and enforces response_url SSRF allowlist', async () => {
    const nowMs = 1_700_000_000_000, ts = String(Math.floor(nowMs / 1000)), staleTs = String(Number(ts) - 301);
    const body = 'command=%2Fcouncil&text=Compare+Postgres+vs+SQLite';
    const mkSig = (t: string) => `v0=${createHmac('sha256', SIGNING_SECRET).update(`v0:${t}:${body}`, 'utf8').digest('hex')}`;

    expect(verifySlackSignature({ signingSecret: SIGNING_SECRET, timestamp: ts, signature: mkSig(ts), rawBody: body, nowMs })).toBe(true);
    expect(verifySlackSignature({ signingSecret: SIGNING_SECRET, timestamp: ts, signature: mkSig(ts), rawBody: `${body}x`, nowMs })).toBe(false);
    expect(verifySlackSignature({ signingSecret: SIGNING_SECRET, timestamp: staleTs, signature: mkSig(staleTs), rawBody: body, nowMs })).toBe(false);
    expect(verifySlackSignature({ signingSecret: SIGNING_SECRET, timestamp: 'bad-ts', signature: mkSig(ts), rawBody: body, nowMs })).toBe(false);
    expect(verifySlackSignature({ signingSecret: '', timestamp: ts, signature: mkSig(ts), rawBody: body, nowMs })).toBe(false);
    expect(verifySlackSignature({ signingSecret: SIGNING_SECRET, timestamp: undefined, signature: mkSig(ts), rawBody: body, nowMs })).toBe(false);

    expect(parseSlackCouncilCommand('Evaluate Redis vs Postgres [thorough] [web] [ws:triatomic]')).toMatchObject({ ok: true, deliberationDepth: 'thorough', enableWebGrounding: true, requestedWorkspace: 'triatomic' });
    expect(parseSlackCouncilCommand('[confidential] [web] Private board deck')).toMatchObject({ ok: true, dataClass: 'confidential', enableWebGrounding: false });
    expect(parseSlackCouncilCommand('[ws:bad slug!] Test problem').ok).toBe(false);
    expect(parseSlackCouncilCommand('   ').ok).toBe(false);

    await expect(postSlackResponseUrl('https://evil.test/hooks/slack', { ok: true })).rejects.toThrow();
    await expect(postSlackResponseUrl('http://hooks.slack.com/commands/1', { ok: true })).rejects.toThrow();
    await expect(postSlackResponseUrl('https://hooks.slack.com.evil.test/commands/1', { ok: true })).rejects.toThrow();
    const posted: string[] = [];
    expect(await postSlackResponseUrl('https://hooks.slack.com/actions/T1/2/abc', { text: 'ok' }, async (u) => { posted.push(String(u)); return new Response('ok', { status: 200 }); })).toEqual({ ok: true, status: 200 });
    expect(posted).toEqual(['https://hooks.slack.com/actions/T1/2/abc']);
  });

  it('handles /api/integrations/slack/commands fail-closed, deduplicates retries, and posts ready draft to response_url', async () => {
    const unconfUrl = await listen(createHubApp({ ownerAdminKey: 'owner-k', slack: { signingSecret: '' } }));
    expect((await fetch(`${unconfUrl}/api/integrations/slack/commands`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'command=%2Fcouncil&text=Hello' })).status).toBe(503);

    const callbacks: Array<{ url: string; body: Record<string, unknown> }> = [];
    const hub = createHubApp({
      store: new MemoryCouncilStore(), ownerAdminKey: 'owner-k', publicBaseUrl: 'https://councilit.ai',
      cloudProviders: { anthropicApiKey: 'a-key', openaiApiKey: 'o-key', geminiApiKey: 'g-key' },
      slack: {
        signingSecret: SIGNING_SECRET, allowedTeamIds: ['T_OK'], allowedChannelIds: ['C_OK'], defaultWorkspace: 'personal', allowPaidCloud: false,
        fetchImpl: async (u, init) => { callbacks.push({ url: String(u), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> }); return new Response('ok', { status: 200 }); },
      },
    });
    const baseUrl = await listen(hub);
    const postCmd = (params: Record<string, string>, sigOpts?: Parameters<typeof signSlack>[1]) => {
      const raw = new URLSearchParams({ command: '/council', ...params }).toString();
      return fetch(`${baseUrl}/api/integrations/slack/commands`, { method: 'POST', headers: signSlack(raw, sigOpts), body: raw });
    };

    expect((await postCmd({ team_id: 'T_OK', channel_id: 'C_OK', text: 'Compare A vs B' }, { secret: 'wrong' })).status).toBe(401);
    expect((await postCmd({ team_id: 'T_BAD', channel_id: 'C_OK', text: 'Compare A vs B' })).status).toBe(403);
    expect((await postCmd({ team_id: 'T_OK', channel_id: 'C_BAD', text: 'Compare A vs B' })).status).toBe(403);
    expect((await postCmd({ command: '/other', team_id: 'T_OK', channel_id: 'C_OK', text: 'Compare A vs B' })).status).toBe(400);
    expect((await postCmd({ team_id: 'T_OK', channel_id: 'C_OK', text: 'Cross workspace [ws:triatomic]' })).status).toBe(403);

    const piiRes = await postCmd({ team_id: 'T_OK', channel_id: 'C_OK', user_id: 'U1', text: `[ws:${FAKE_ANTHROPIC_KEY}] SSN 123-45-6789` });
    const piiJson = (await piiRes.json()) as { response_type: string; text: string };
    expect([piiRes.status, piiJson.response_type]).toEqual([200, 'ephemeral']);
    expect(piiJson.text).toContain('Blocked: potential secret or PII detected');
    expect(piiJson.text).not.toContain(FAKE_ANTHROPIC_KEY);
    expect(await hub.store.listCouncils()).toHaveLength(0);

    const cmdParams = { team_id: 'T_OK', channel_id: 'C_OK', user_id: 'U_JEFF', trigger_id: 'trig_1', response_url: 'https://hooks.slack.com/commands/T_OK/1/abc', text: 'Should we deploy Postgres read replicas? [thorough] [web]' };
    const [okRes, dupCmdRes] = await Promise.all([postCmd(cmdParams), postCmd(cmdParams)]);
    const okJson = (await okRes.json()) as { response_type: string; blocks: Array<Record<string, unknown>> };
    expect([okRes.status, dupCmdRes.status, okJson.response_type]).toEqual([200, 200, 'in_channel']);
    expect(okJson.blocks.map((b) => b.type)).toEqual(['header', 'section', 'context', 'actions']);

    const councils = await hub.store.listCouncils();
    expect(councils).toHaveLength(1);
    expect(councils[0]).toMatchObject({ workspaceId: 'personal', deliberationDepth: 'thorough', enableWebGrounding: true, allowPaidCloudSeats: false });
    expect(councils[0].seats.every((s) => s.wakeMode !== 'byok_api')).toBe(true);

    // When council produces a draft and emits an update, Slack response_url receives the Accept Draft button.
    const c = councils[0];
    submitContribution(c, { seatId: 'claude-code', expectedBriefRevision: 1, kind: 'proposal', summary: 'Use replica', body: 'Helps read latency.' });
    submitContribution(c, { seatId: 'codex', expectedBriefRevision: 1, kind: 'proposal', summary: 'Use replica', body: 'Safe failover.' });
    submitContribution(c, { seatId: 'antigravity', expectedBriefRevision: 1, kind: 'proposal', summary: 'Use replica', body: 'Good ROI.' });
    const d = proposeDraft(c, { chairSeatId: 'hub-chair', expectedBriefRevision: 1, markdown: '# Decision\nDeploy read replica.', whatCouldChange: 'Write load', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', openCritiqueRound: false });
    await hub.store.saveCouncil(c, 'council.draft_published', 'hub-chair');
    await fetch(`${baseUrl}/api/councils/${c.id}/project`, { method: 'PATCH', headers: { Authorization: 'Bearer owner-k', 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: null }) });
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0].url).toBe('https://hooks.slack.com/commands/T_OK/1/abc');
    const cbActions = ((callbacks[0].body.blocks as Array<Record<string, unknown>>)[3].elements as Array<Record<string, unknown>>);
    expect(cbActions[1]).toMatchObject({ action_id: 'council_accept_draft', value: JSON.stringify({ councilId: c.id, draftHash: d.draftHash }) });
  });

  it('enforces approver auth and accepts exact draftHash via /api/integrations/slack/interactions', async () => {
    const store = new MemoryCouncilStore();
    const seats = [
      { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', vendorVerified: true, modelId: 'claude', wakeMode: 'manual' as const, role: 'chair' as const, leaseSeconds: 900 },
      { seatId: 'claude-code', displayName: 'Claude', vendor: 'anthropic', vendorVerified: true, modelId: 'claude', wakeMode: 'manual' as const, role: 'proposer' as const, leaseSeconds: 900 },
      { seatId: 'codex', displayName: 'Codex', vendor: 'openai', vendorVerified: true, modelId: 'gpt', wakeMode: 'manual' as const, role: 'proposer' as const, leaseSeconds: 900 },
    ];
    const council = createCouncil({ id: 'CI-SLACK1', workspaceId: 'personal', title: 'Slack Draft Decision', problem: 'Choose Option A vs Option B', chairSeatId: 'hub-chair', seats });
    submitContribution(council, { seatId: 'claude-code', expectedBriefRevision: 1, kind: 'proposal', summary: 'Pick A', body: 'Option A is faster.' });
    submitContribution(council, { seatId: 'codex', expectedBriefRevision: 1, kind: 'proposal', summary: 'Pick A', body: 'Option A is cheaper.' });
    const draft = proposeDraft(council, { chairSeatId: 'hub-chair', expectedBriefRevision: 1, markdown: `# Recommendation\nPick **Option A**.\n${'x'.repeat(2500)}`, whatCouldChange: 'Pricing', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', openCritiqueRound: false });
    await store.createCouncilIfAbsent(council, 'council.created', 'owner');
    await store.createCouncilIfAbsent(createCouncil({ id: 'CI-OTHER1', workspaceId: 'triatomic', title: 'Triatomic', problem: 'Private fund decision', chairSeatId: 'hub-chair', seats }), 'council.created', 'owner');

    const blocks = buildSlackCouncilBlocks(council, 'https://councilit.ai').blocks;
    expect((blocks[1] as { text: { text: string } }).text.text.length).toBeLessThanOrEqual(2200);
    expect(((blocks[3] as { elements: Array<{ url?: string }> }).elements)[0]?.url).toBe('https://councilit.ai/?council=CI-SLACK1');

    const callbacks: string[] = [];
    const hub = createHubApp({
      store, ownerAdminKey: 'owner-k', publicBaseUrl: 'https://councilit.ai',
      slack: { signingSecret: SIGNING_SECRET, allowedTeamIds: ['T_OK'], allowedChannelIds: ['C_OK'], allowedApproverUserIds: ['U99'], defaultWorkspace: 'personal', fetchImpl: async (u) => { callbacks.push(String(u)); return new Response('ok', { status: 200 }); } },
    });
    const baseUrl = await listen(hub);
    const postAction = (payloadObj: Record<string, unknown>, sigOpts?: Parameters<typeof signSlack>[1]) => {
      const raw = new URLSearchParams({ payload: JSON.stringify(payloadObj) }).toString();
      return fetch(`${baseUrl}/api/integrations/slack/interactions`, { method: 'POST', headers: signSlack(raw, sigOpts), body: raw });
    };
    const mkPayload = (userId: string, councilId: string, draftHash: string, extra: Record<string, unknown> = {}) => ({
      type: 'block_actions', team: { id: 'T_OK' }, channel: { id: 'C_OK' }, user: { id: userId, name: 'Jeff Huber' },
      actions: [{ action_id: 'council_accept_draft', value: JSON.stringify({ councilId, draftHash }) }], ...extra,
    });

    expect((await postAction(mkPayload('U99', 'CI-SLACK1', draft.draftHash), { secret: 'bad' })).status).toBe(401);
    expect((await postAction({ ...mkPayload('U99', 'CI-SLACK1', draft.draftHash), team: { id: 'T_BAD' } })).status).toBe(403);
    expect((await postAction(mkPayload('U_UNAUTH', 'CI-SLACK1', draft.draftHash))).status).toBe(403);
    const noApproverUrl = await listen(createHubApp({ store, ownerAdminKey: 'owner-k', slack: { signingSecret: SIGNING_SECRET, allowedTeamIds: ['T_OK'], allowedUserIds: ['U99'], allowedApproverUserIds: [] } }));
    const naRaw = new URLSearchParams({ payload: JSON.stringify(mkPayload('U99', 'CI-SLACK1', draft.draftHash)) }).toString();
    expect((await fetch(`${noApproverUrl}/api/integrations/slack/interactions`, { method: 'POST', headers: signSlack(naRaw), body: naRaw })).status).toBe(403);
    expect((await postAction(mkPayload('U99', 'CI-OTHER1', 'sha256:x'))).status).toBe(403);

    const orgInstall = (teamId: string) => ({ team: null, user: { id: 'U99', team_id: teamId } });
    expect((await postAction(mkPayload('U99', 'CI-SLACK1', 'sha256:stale', orgInstall('T_BAD')))).status).toBe(403);
    const staleRes = await postAction(mkPayload('U99', 'CI-SLACK1', 'sha256:stale', orgInstall('T_OK')));
    expect([staleRes.status, (await staleRes.json()).error]).toEqual([200, 'stale_draft_hash']);

    const okRes = await postAction(mkPayload('U99', 'CI-SLACK1', draft.draftHash, { response_url: 'https://hooks.slack.com/actions/T_OK/1/xyz' }));
    expect([okRes.status, ((await okRes.json()) as { replace_original: boolean }).replace_original]).toEqual([200, true]);
    expect((await store.getCouncil('CI-SLACK1'))!).toMatchObject({ status: 'accepted', accepted: { ownerId: 'slack:U99', ownerName: 'Jeff Huber', draftHash: draft.draftHash } });
    expect(callbacks).toEqual(['https://hooks.slack.com/actions/T_OK/1/xyz']);

    const dupRes = await postAction(mkPayload('U99', 'CI-SLACK1', draft.draftHash));
    expect([dupRes.status, (await dupRes.json()).error]).toEqual([200, 'already_accepted']);
  });

  it('fails closed without team plus user/channel allowlists and rate-limits /council per Slack user', async () => {
    const store = new MemoryCouncilStore();
    const postTo = (baseUrl: string, path: string, params: Record<string, string>) => {
      const raw = new URLSearchParams(params).toString();
      return fetch(`${baseUrl}/api/integrations/slack/${path}`, { method: 'POST', headers: signSlack(raw), body: raw });
    };
    const cmd = { command: '/council', team_id: 'T_OK', channel_id: 'C_OK', user_id: 'U1', text: 'Compare A vs B' };
    const action = { payload: JSON.stringify({ type: 'block_actions', team: { id: 'T_OK' }, channel: { id: 'C_OK' }, user: { id: 'U1' }, actions: [] }) };
    for (const extra of [{}, { allowedTeamIds: ['T_OK'] }, { allowedUserIds: ['U1'], allowedChannelIds: ['C_OK'] }]) {
      const url = await listen(createHubApp({ store, ownerAdminKey: 'owner-k', slack: { signingSecret: SIGNING_SECRET, ...extra } }));
      const res = await postTo(url, 'commands', cmd);
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([403, 'slack_allowlist_not_configured']);
      expect((await postTo(url, 'interactions', action)).status).toBe(403);
    }
    expect(await store.listCouncils()).toHaveLength(0);

    const url = await listen(createHubApp({ store, ownerAdminKey: 'owner-k', slack: { signingSecret: SIGNING_SECRET, allowedTeamIds: ['T_OK'], allowedUserIds: ['U1', 'U2'], commandsPerUserPerHour: 2 } }));
    const limitedJson = async (res: Response) => ((await res.json()) as { error?: string }).error;
    expect(await limitedJson(await postTo(url, 'commands', { ...cmd, text: '[ws:triatomic] Other', trigger_id: 't0' }))).toBe('forbidden_workspace');
    const burst = await Promise.all(['t1', 't2', 't3'].map((t) => postTo(url, 'commands', { ...cmd, channel_id: 'C_ANY', trigger_id: t }).then(limitedJson)));
    expect(burst.filter((e) => e === 'slack_rate_limited')).toHaveLength(1);
    expect((await postTo(url, 'commands', { ...cmd, trigger_id: 't1' })).status).toBe(200);
    expect((await postTo(url, 'commands', { ...cmd, user_id: 'U2', trigger_id: 't4' })).status).toBe(200);
    expect((await postTo(url, 'commands', { ...cmd, user_id: 'U3', trigger_id: 't5' })).status).toBe(403);
    expect(await store.listCouncils()).toHaveLength(3);
    // Quota is durable: a fresh Hub process sharing the store still enforces it.
    const restarted = await listen(createHubApp({ store, ownerAdminKey: 'owner-k', slack: { signingSecret: SIGNING_SECRET, allowedTeamIds: ['T_OK'], allowedUserIds: ['U1', 'U2'], commandsPerUserPerHour: 2 } }));
    expect(await limitedJson(await postTo(restarted, 'commands', { ...cmd, trigger_id: 't6' }))).toBe('slack_rate_limited');
    expect(await store.listCouncils()).toHaveLength(3);
  });
});
