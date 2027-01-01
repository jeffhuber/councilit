import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

const WEBHOOK_SECRET = `whsec_${Buffer.from('super-secret-email-webhook-key-32b').toString('base64')}`;
const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'api03-ABCDEF1234567890abcdef1234567890'].join('-');
const FAKE_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF', 'utf8');
const AUTH_OK = { spf: 'pass', dkim: 'pass', dmarc: 'pass' };

function signWebhook(body: string, opts: { id?: string; ts?: number; secret?: string; prefix?: 'svix' | 'webhook' } = {}) {
  const id = opts.id ?? 'msg_1', ts = String(opts.ts ?? Math.floor(Date.now() / 1000)), sec = opts.secret ?? WEBHOOK_SECRET, p = opts.prefix ?? 'svix';
  const key = sec.startsWith('whsec_') ? Buffer.from(sec.slice(6), 'base64') : Buffer.from(sec, 'utf8');
  return { 'Content-Type': 'application/json', [`${p}-id`]: id, [`${p}-timestamp`]: ts, [`${p}-signature`]: `v1,${createHmac('sha256', key).update(`${id}.${ts}.${body}`, 'utf8').digest('base64')}` };
}

describe('Milestone 5b PR 3: Email-to-Council Intake & PDF Readout Replies', () => {
  const hubs: HubInstance[] = [];
  afterEach(async () => { while (hubs.length > 0) await hubs.pop()!.close(); });
  const listen = async (hub: HubInstance) => { hubs.push(hub); await new Promise<void>((r) => hub.server.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`; };

  it('fails closed when unconfigured, validates signatures/sender-auth/ACLs/loops/directives, and blocks PII without echoing secrets', async () => {
    const unconfUrl = await listen(createHubApp({ ownerAdminKey: 'owner-k', emailIntake: { webhookSecret: '' } }));
    expect((await fetch(`${unconfUrl}/api/webhooks/email/inbound`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(503);

    const sent: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => String(input) === 'https://api.resend.com/emails'
      ? (sent.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>), new Response('{"id":"re_1"}', { status: 200 })) : new Response('not found', { status: 404 });
    const hub = createHubApp({
      ownerAdminKey: 'owner-k', publicBaseUrl: 'https://councilit.ai',
      googleAuth: { userWorkspaces: { 'jeff@example.com': { workspaces: ['personal', 'family', 'triatomic'], isAdmin: true }, 'angel@example.com': ['angel', 'family'] } },
      emailIntake: { webhookSecret: WEBHOOK_SECRET, resendApiKey: 're_test', fetchImpl: mockFetch },
    });
    const baseUrl = await listen(hub);
    const post = (payload: unknown, sigOpts?: Parameters<typeof signWebhook>[1]) => { const b = JSON.stringify(payload); return fetch(`${baseUrl}/api/webhooks/email/inbound`, { method: 'POST', headers: signWebhook(b, sigOpts), body: b }); };

    const settings = (await (await fetch(`${baseUrl}/api/settings?workspace=personal`, { headers: { Authorization: 'Bearer owner-k' } })).json()) as { integrations: { emailIntake: { enabled: boolean; aliases: string[] } } };
    expect(settings.integrations.emailIntake).toMatchObject({ enabled: true, aliases: expect.arrayContaining(['ask@councilit.com']) });

    const ev = { type: 'email.received', data: { email_id: 'e_s', from: 'jeff@example.com', to: ['ask@councilit.com'], subject: 'Test', text: 'Compare A vs B', authentication: AUTH_OK } };
    expect((await post(ev, { secret: 'whsec_d3Jvbmc=' })).status).toBe(401);
    expect((await post(ev, { ts: Math.floor(Date.now() / 1000) - 600 })).status).toBe(401);
    expect(await (await post({ type: 'email.delivered', data: {} })).json()).toMatchObject({ ok: true, ignored: true });
    expect(await (await post({ type: 'email.received', data: { email_id: 'e_l1', from: 'Council <ask@councilit.com>', to: ['ask@councilit.com'], subject: 'Loop', text: 'hello' } })).json()).toMatchObject({ ok: true, ignored: true, reason: 'loop_sender' });
    expect(await (await post({ type: 'email.received', data: { email_id: 'e_l2', from: 'jeff@example.com', to: ['ask@councilit.com'], subject: 'OOO', text: 'away', headers: { 'Auto-Submitted': 'auto-replied' } } })).json()).toMatchObject({ ok: true, ignored: true, reason: 'auto_generated_loop' });
    expect((await post({ type: 'email.received', data: { email_id: 'e_u', from: 'stranger@evil.test', to: ['ask@councilit.com'], subject: 'Hi', text: 'Blocked', authentication: AUTH_OK } })).status).toBe(403);
    expect((await post({ type: 'email.received', data: { email_id: 'e_x', from: 'Angel <angel@example.com>', to: ['triatomic@councilit.com'], subject: 'Fund', text: 'Cross', authentication: AUTH_OK } }, { prefix: 'webhook' })).status).toBe(403);
    expect((await post({ type: 'email.received', data: { email_id: 'e_spoof', from: 'jeff@example.com', to: ['ask@councilit.com'], subject: 'Spoofed', text: 'No DMARC', authentication: { dmarc: 'fail', spf: 'pass', dkim: 'pass' } } })).status).toBe(403);
    expect((await post({ type: 'email.received', data: { email_id: 'e_forged_hdr', from: 'jeff@example.com', to: ['ask@councilit.com'], subject: 'Forged AR', text: 'Raw header ignored', headers: { 'Authentication-Results': 'mx.resend.com; dmarc=pass header.from=example.com' } } })).status).toBe(403);

    const piiRes = await post({ type: 'email.received', data: { email_id: 'e_pii', message_id: '<pii@m>', from: 'jeff@example.com', to: ['personal@councilit.com'], subject: `Keys ${FAKE_ANTHROPIC_KEY}`, text: `SSN 123-45-6789`, authentication: AUTH_OK } });
    expect(piiRes.status).toBe(202); expect(await piiRes.json()).toEqual({ ok: true, blocked: 'sensitive_data_detected' });
    expect(await hub.store.listCouncils()).toHaveLength(0); expect(sent).toHaveLength(1);
    expect(String(sent[0].subject)).not.toContain(FAKE_ANTHROPIC_KEY); expect(String(sent[0].text)).not.toContain('123-45-6789');

    // Regression: unscanned image attachments fail closed at the privacy gate.
    const imgRes = await post({ type: 'email.received', data: { email_id: 'e_img', from: 'jeff@example.com', to: ['ask@councilit.com'], subject: 'Screenshot', text: 'Review this', authentication: AUTH_OK, attachments: [{ filename: 'secret.png', content_type: 'image/png', contentBase64: 'iVBORw0KGgo=' }] } });
    expect(imgRes.status).toBe(202); expect(await imgRes.json()).toEqual({ ok: true, blocked: 'sensitive_data_detected' });

    // Regression: forwarded body [web]/[thorough] cannot enable web grounding, while [confidential] fails closed.
    const confRes = await post({ type: 'email.received', data: { email_id: 'e_c', from: 'jeff@example.com', to: ['ask@councilit.com'], subject: 'Private [confidential] [web]', text: 'Board comp analysis', authentication: AUTH_OK } });
    expect(confRes.status).toBe(202);
    expect((await hub.store.getCouncil(((await confRes.json()) as { councilId: string }).councilId))!).toMatchObject({ dataClass: 'confidential', enableWebGrounding: false, allowPaidCloudSeats: false });

    const fwdRes = await post({ type: 'email.received', data: { email_id: 'e_fwd', from: 'jeff@example.com', to: ['ask@councilit.com'], subject: 'Vendor Quote', text: 'Forwarded body containing [web] [thorough] text', authentication: AUTH_OK } });
    expect(fwdRes.status).toBe(202);
    expect((await hub.store.getCouncil(((await fwdRes.json()) as { councilId: string }).councilId))!).toMatchObject({ deliberationDepth: 'quick', enableWebGrounding: false });

    // Regression: transient council creation failure releases dedupe lock so webhook retries succeed.
    const origCreate = hub.store.createCouncilIfAbsent.bind(hub.store);
    let failOnce = true;
    hub.store.createCouncilIfAbsent = async (...args) => { if (failOnce) { failOnce = false; throw new Error('db_transient'); } return origCreate(...args); };
    const retryEv = { type: 'email.received', data: { email_id: 'e_retry', from: 'jeff@example.com', to: ['ask@councilit.com'], subject: 'Retryable Brief', text: 'Compare Option X vs Y', authentication: AUTH_OK } };
    expect((await post(retryEv)).status).toBe(500);
    const retryOk = await post(retryEv);
    expect(retryOk.status).toBe(202);
    expect(await retryOk.json()).toMatchObject({ ok: true, workspaceId: 'personal' });
  });

  it('ingests Resend receiving email + PDF attachment, deduplicates retries, runs hosted 3-vendor panel, emails PDF readout once, and blocks revoked access', async () => {
    const replies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input), b = String(init?.body ?? '');
      if (url === 'https://api.resend.com/emails/receiving/em_123') return new Response(JSON.stringify({ html: '<p>Compare <b>Monterey</b> vs Carmel</p>', authentication: AUTH_OK, attachments: [{ id: 'a1' }] }), { status: 200 });
      if (url === 'https://api.resend.com/emails/receiving/em_123/attachments') return new Response(JSON.stringify({ data: [{ id: 'a1', filename: 'itinerary.pdf', content_type: 'application/pdf', download_url: 'https://files.resend.com/signed/itinerary.pdf' }] }), { status: 200 });
      if (url === 'https://files.resend.com/signed/itinerary.pdf') return new Response(FAKE_PDF, { status: 200, headers: { 'content-length': String(FAKE_PDF.length) } });
      if (url === 'https://api.resend.com/emails') { replies.push(JSON.parse(b) as Record<string, unknown>); return new Response('{"id":"re_r1"}', { status: 200 }); }
      if (url.includes('api.anthropic.com')) return new Response(JSON.stringify({ content: [{ text: b.includes('Built-in Hub Chair') ? JSON.stringify({ markdown: '# Decision\nPick **Monterey**.', whatCouldChange: 'Hotel rates', versionNote: 'v1', gateOutcomeHint: 'ready_to_accept', dispositions: [] }) : JSON.stringify({ summary: 'Claude picks Monterey', body: 'Fits budget.' }) }], usage: { input_tokens: 400, output_tokens: 150 } }), { status: 200 });
      if (url.includes('api.openai.com')) {
        const content = b.includes('Peer Critique') ? JSON.stringify({ summary: 'Sign off', body: 'Solid.', signOff: true, findings: [] }) : JSON.stringify({ summary: 'OpenAI picks Monterey', body: 'Great beach.' });
        return new Response(
          JSON.stringify(
            url.includes('/v1/responses')
              ? { status: 'completed', output_text: content, output: [{ type: 'web_search_call' }], usage: { input_tokens: 300, output_tokens: 120 } }
              : { choices: [{ message: { content } }], usage: { prompt_tokens: 300, completion_tokens: 120 } },
          ),
          { status: 200 },
        );
      }
      if (url.includes('generativelanguage.googleapis.com')) return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: b.includes('Peer Critique') ? JSON.stringify({ summary: 'Sign off', body: 'Endorsed.', signOff: true, findings: [] }) : JSON.stringify({ summary: 'Gemini picks Carmel', body: 'Walkable.' }) }] } }], usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 100 } }), { status: 200 });
      return new Response('not found', { status: 404 });
    };
    const hub = createHubApp({
      store: new MemoryCouncilStore(), ownerAdminKey: 'owner-k', publicBaseUrl: 'https://councilit.ai',
      googleAuth: { userWorkspaces: { 'jeff@example.com': { workspaces: ['personal', 'family', 'triatomic'], isAdmin: true } } },
      cloudProviders: { anthropicApiKey: 'a-key', openaiApiKey: 'o-key', geminiApiKey: 'g-key', fetchImpl: mockFetch },
      pdfExtractImpl: async () => 'Itinerary budget: $1,800 max for 2 nights.',
      emailIntake: { webhookSecret: WEBHOOK_SECRET, resendApiKey: 're_test', allowPaidCloud: true, fetchImpl: mockFetch },
    });
    const baseUrl = await listen(hub);
    const body = JSON.stringify({ type: 'email.received', data: { email_id: 'em_123', message_id: '<orig-123@gmail.com>', from: 'Jeff <jeff@example.com>', to: ['ask+family@councilit.com'], subject: 'Weekend Trip [thorough] [web]', attachments: [{ id: 'a1' }] } });
    const res1 = await fetch(`${baseUrl}/api/webhooks/email/inbound`, { method: 'POST', headers: signWebhook(body, { id: 'svix_123' }), body });
    expect(res1.status).toBe(202);
    const created = (await res1.json()) as { ok: boolean; councilId: string; workspaceId: string };
    expect(created).toMatchObject({ ok: true, workspaceId: 'family' });
    expect(await (await fetch(`${baseUrl}/api/webhooks/email/inbound`, { method: 'POST', headers: signWebhook(body, { id: 'svix_123' }), body })).json()).toMatchObject({ ok: true, ignored: true, reason: 'duplicate_message' });

    const deadline = Date.now() + 5000;
    while (replies.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    const council = (await hub.store.getCouncil(created.councilId))!;
    expect(council).toMatchObject({ workspaceId: 'family', deliberationDepth: 'thorough', enableWebGrounding: true, allowPaidCloudSeats: true });
    expect(council.attachments[0]?.filename).toBe('itinerary.pdf');
    await hub.emailIntake.onCouncilUpdated(council);
    expect(replies).toHaveLength(1);
    const reply = replies[0] as { to: string[]; subject: string; headers: Record<string, string>; text: string; attachments: Array<{ filename: string; content: string }> };
    expect(reply).toMatchObject({ to: ['jeff@example.com'], subject: `Re: Weekend Trip [thorough] [web] [Council It · ${council.id}]`, headers: { 'In-Reply-To': '<orig-123@gmail.com>', References: '<orig-123@gmail.com>' } });
    expect(reply.text).toContain(`https://councilit.ai/?council=${council.id}`);
    expect(Buffer.from(reply.attachments[0].content, 'base64').subarray(0, 5).toString('ascii')).toBe('%PDF-');

    // Revoked workspace access prevents readout delivery
    await hub.store.upsertUserAccess({ email: 'jeff@example.com', displayName: 'Jeff', allowedWorkspaces: ['personal'], isAdmin: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    await hub.store.createEmailIntakeJobIfAbsent({ id: 'emj_rev', providerMessageId: 'em_rev', councilId: council.id, workspaceId: 'family', senderEmail: 'jeff@example.com', recipientAlias: 'family@councilit.com', replySubject: 'Revoked', inReplyTo: null, status: 'queued', error: null, createdAt: new Date().toISOString(), sentAt: null });
    await hub.emailIntake.onCouncilUpdated(council);
    expect(replies).toHaveLength(1);
  });
});
