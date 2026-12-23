import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bindDesignArtifactHtml, DESIGN_SANDBOX_CSP, submitContribution } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import {
  buildClaudeVisionStreamInput,
  compactAttachmentText,
  downloadCouncilAttachments,
  parseClaudeStreamJsonResult,
  stageImageAttachments,
} from '../../runner/src/index.js';

const MIN_JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x08, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
  Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x00, 0x11, 0x22, 0xff, 0xd9]),
]);

describe('Hosted Vision Grounding & UI Design Prototype Artifacts', () => {
  let hub: HubInstance | null = null;
  const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  it('sanitizes HTML via strict WHATWG allowlist, strips encoded meta refresh/SMIL/scripts/links, and binds only real <img src>', () => {
    const bound = bindDesignArtifactHtml(
      '<meta http-equiv="&#114;efresh" content="0;url=https://evil.example"><script>x()</script><svg><a><set attributeName="href" to="https://evil.example"/></a><rect width="10" height="10"/></svg><div title="<img src=\'{{attachment:1}}\'>"><a href="https://evil.example/?q={{attachment:1}}">ext</a><img src="{{attachment:1}}" onload="evil()"/><img src="attachment:att_bad"/></div>',
      [
        { index: 1, id: 'att_ok', filename: 'p1.jpg', dataUri: 'data:image/jpeg;base64,AAAA' },
        { index: 2, id: 'att_bad', filename: 'x.html', dataUri: 'javascript:alert(1)' },
      ],
    );
    expect(bound).toContain('src="data:image/jpeg;base64,AAAA"');
    expect(bound).toContain('<rect width="10" height="10">');
    expect(bound).not.toContain('evil.example');
    expect(bound).not.toContain('<script');
    expect(bound).not.toContain('<set');
    expect(bound).not.toContain('onload');
    expect(bound).not.toContain('javascript:alert(1)');
    expect(bound).toContain(DESIGN_SANDBOX_CSP);
    expect(() =>
      bindDesignArtifactHtml('<img src="{{attachment:1}}"/>'.repeat(30), [{ index: 1, id: 'att_ok', filename: 'p1.jpg', dataUri: 'data:image/jpeg;base64,AAAA' }]),
    ).toThrow(/expansion exceeds/);
  });

  it('sends native vision blocks to all 3 hosted vendors, runs ui_design Thorough Mode, and serves /export.html', async () => {
    const seen = { anthropicImg: false, openaiImg: false, geminiImg: false, criticSawArtifact: false, sawHtmlEvidence: false };
    let chairCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const raw = String(init?.body ?? '');
      if (url.includes('api.anthropic.com')) {
        const body = JSON.parse(raw) as {
          max_tokens: number;
          tools?: Array<{ input_schema?: { required?: string[] } }>;
          messages: Array<{ content: unknown }>;
        };
        const content = body.messages[0]?.content;
        if (Array.isArray(content) && content.some((b: { type?: string }) => b.type === 'image')) seen.anthropicImg = true;
        if (raw.includes('Devin CubeSnap Mockup')) seen.sawHtmlEvidence = true;
        if (raw.includes('emit_chair_draft')) {
          chairCalls += 1;
          expect(body.max_tokens).toBe(7200);
          expect(body.tools?.[0]?.input_schema?.required).toContain('artifactHtml');
          const textPart = Array.isArray(content) ? (content.find((b: { type?: string }) => b.type === 'text') as { text?: string })?.text ?? '{}' : String(content);
          const usr = JSON.parse(textPart) as { openBlockingFindings?: Array<{ id: string }>; missingRequiredFindingIds?: string[] };
          // Simulate omitting an open P1 finding on the first Draft v2 attempt so the 1-shot budget-reserved repair retry runs.
          const omitOnFirstV2 = chairCalls === 2;
          if (chairCalls === 3) {
            expect(usr.missingRequiredFindingIds?.length).toBe(1);
          }
          const dispositions = omitOnFirstV2
            ? []
            : (usr.openBlockingFindings ?? []).map((f) => ({ findingId: f.id, decision: 'accepted', reason: 'Updated flip cue.' }));
          const draftLabel = chairCalls === 1 ? 'v1' : 'v2';
          return new Response(JSON.stringify({
            content: [{ type: 'tool_use', input: { markdown: `## Design Draft ${draftLabel}\nClearer layout.`, artifactHtml: `<!doctype html><html><head></head><body><img src="{{attachment:1}}"/><h1>Draft ${draftLabel}</h1></body></html>`, whatCouldChange: 'Hand video.', versionNote: draftLabel, gateOutcomeHint: 'ready_to_accept', dispositions } }],
            usage: { input_tokens: 1500, output_tokens: 600 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (raw.includes('emit_critique')) {
          expect(body.max_tokens).toBe(2400);
          return new Response(JSON.stringify({
            content: [{ type: 'tool_use', input: { summary: 'Claude R2 sign-off', body: 'Clean.', signOff: true, findings: [] } }],
            usage: { input_tokens: 1100, output_tokens: 180 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        expect(body.max_tokens).toBe(6400);
        expect(body.tools?.[0]?.input_schema?.required).toContain('artifactHtml');
        return new Response(JSON.stringify({
          content: [{ type: 'tool_use', input: { summary: 'Claude R1', body: 'Tighten copy.', artifactHtml: '<!doctype html><html><head></head><body><img src="{{attachment:1}}"/>Claude</body></html>' } }],
          usage: { input_tokens: 1200, output_tokens: 500 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('api.openai.com')) {
        const body = JSON.parse(raw) as { messages: Array<{ content: unknown }> };
        if (Array.isArray(body.messages[1]?.content) && (body.messages[1].content as Array<{ type?: string }>).some((b) => b.type === 'image_url')) seen.openaiImg = true;
        const isCritic = raw.includes('adversarial Round-2 peer critic');
        if (isCritic && raw.includes('<h1>Draft v1</h1>')) seen.criticSawArtifact = true;
        const payload = isCritic
          ? { summary: 'OpenAI R2', body: 'Add pause button.', signOff: false, findings: [{ severity: 'P1', summary: 'Reduced-motion toggle', evidence: 'Auto-loop lacks pause', proposedFix: 'Add Pause/Play button', citedUrls: [] }] }
          : { summary: 'OpenAI R1', body: 'Highlight centers.', artifactHtml: '<div><img src="{{attachment:1}}"/>OpenAI</div>' };
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }], usage: { prompt_tokens: 1100, completion_tokens: 400 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      const body = JSON.parse(raw) as { contents: Array<{ parts: Array<{ inlineData?: unknown }> }>; generationConfig?: { responseSchema?: { required?: string[] } } };
      if (body.contents[0]?.parts.some((p) => Boolean(p.inlineData))) seen.geminiImg = true;
      const isCritic = raw.includes('adversarial Round-2 peer critic');
      if (!isCritic) expect(body.generationConfig?.responseSchema?.required).toContain('artifactHtml');
      const payload = isCritic
        ? { summary: 'Gemini R2', body: 'Looks solid.', signOff: true, findings: [] }
        : { summary: 'Gemini R1', body: 'Unify checklist.', artifactHtml: '<div><img src="{{attachment:1}}"/>Gemini</div>' };
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 400 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', cloudProviders: { anthropicApiKey: 'a', openaiApiKey: 'o', geminiApiKey: 'g', fetchImpl: mockFetch } });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const createRes = await fetch(`${base}/api/councils`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal', title: 'Cube Snap Redesign', problem: 'Improve wording and flip animation.', category: 'ui_design',
        deliberationDepth: 'thorough', allowPaidCloudSeats: true, budgetCapUsd: 2, chairSeatId: 'hub-chair',
        seats: [
          { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', wakeMode: 'byok_api', role: 'chair' },
          { seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'byok_api', role: 'proposer' },
          { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'byok_api', role: 'proposer' },
          { seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', wakeMode: 'byok_api', role: 'proposer' },
        ],
        attachments: [
          { filename: 'photo1.jpg', mimeType: 'image/jpeg', contentBase64: MIN_JPEG.toString('base64') },
          { filename: 'devin-mock.html', mimeType: 'text/html', contentBase64: Buffer.from('<main>Devin CubeSnap Mockup</main>').toString('base64') },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { council: created } = (await createRes.json()) as { council: { id: string } };
    for (let i = 0; i < 40; i += 1) {
      if ((await hub.store.getCouncil(created.id))?.status === 'ready_to_accept') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const done = (await hub.store.getCouncil(created.id))!;
    expect(done.status).toBe('ready_to_accept');
    expect(chairCalls).toBe(3);
    expect(done.drafts).toHaveLength(2);
    expect(done.drafts[1].artifactHtml).toContain('Draft v2');
    expect(seen).toEqual({ anthropicImg: true, openaiImg: true, geminiImg: true, criticSawArtifact: true, sawHtmlEvidence: true });

    const expRes = await fetch(`${base}/api/councils/${created.id}/export.html`, { headers: { Authorization: 'Bearer owner-secret' } });
    expect(expRes.status).toBe(200);
    expect(expRes.headers.get('content-security-policy')).toContain("sandbox; default-src 'none'");
    expect(expRes.headers.get('content-security-policy')).toContain("script-src 'none'");
    expect(expRes.headers.get('cache-control')).toBe('private, no-store');
    const exportedHtml = await expRes.text();
    expect(exportedHtml).toContain(DESIGN_SANDBOX_CSP);
    expect(exportedHtml).toContain('data:image/jpeg;base64,');
    expect(exportedHtml).toContain('Draft v2');

    // Sealed Blind R1 proposal export must fail closed with 403
    const sealedRes = await fetch(`${base}/api/councils`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal', title: 'Sealed Design', problem: 'Verify sealed export block.', category: 'ui_design', chairSeatId: 'chair-1',
        seats: [
          { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
          { seatId: 's1', displayName: 'S1', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
          { seatId: 's2', displayName: 'S2', vendor: 'google', wakeMode: 'manual', role: 'proposer' },
        ],
      }),
    });
    const { council: sealedC } = (await sealedRes.json()) as { council: { id: string } };
    const storedSealed = (await hub.store.getCouncil(sealedC.id))!;
    const sub = submitContribution(storedSealed, { seatId: 's1', expectedBriefRevision: 1, kind: 'proposal', summary: 'Secret', body: 'Body', artifactHtml: '<p>Secret</p>' });
    await hub.store.saveCouncil(storedSealed);
    expect((await fetch(`${base}/api/councils/${sealedC.id}/export.html?proposalId=${sub.contribution.id}`, { headers: { Authorization: 'Bearer owner-secret' } })).status).toBe(403);
  });

  it('supports MCP artifact_html, seat-scoped attachment auth, and Mac Studio runner vision staging', async () => {
    hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const createRes = await fetch(`${base}/api/councils`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal',
        title: 'Local Runner Cube Snap',
        problem: 'Test MCP + Mac Studio runner multimodal design flow.',
        category: 'ui_design',
        chairSeatId: 'chair-bot',
        seats: [
          { seatId: 'chair-bot', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair' },
          { seatId: 'claude-code', displayName: 'Claude Code', vendor: 'anthropic', wakeMode: 'push_runner', role: 'proposer' },
          { seatId: 'codex', displayName: 'Codex', vendor: 'openai', wakeMode: 'push_runner', role: 'proposer' },
        ],
        attachments: [
          { filename: 'cube-p1.jpg', mimeType: 'image/jpeg', contentBase64: MIN_JPEG.toString('base64') },
          {
            filename: 'restricted-ref.html',
            mimeType: 'text/html',
            contentBase64: Buffer.from('<p>Secret<img src="data:image/png;base64,' + 'A'.repeat(120) + '"/></p>').toString('base64'),
            restrictedSeats: ['claude-code'],
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { council } = (await createRes.json()) as { council: { id: string; attachments: Array<{ id: string }> } };
    const [imgAtt, restrictedAtt] = council.attachments;

    const claudeTok = (await hub.auth.issueSeatToken({ workspaceId: 'personal', councilId: council.id, seatId: 'claude-code', vendor: 'anthropic' })).rawToken;
    const codexTok = (await hub.auth.issueSeatToken({ workspaceId: 'personal', councilId: council.id, seatId: 'codex', vendor: 'openai' })).rawToken;
    const chairTok = (await hub.auth.issueSeatToken({ workspaceId: 'personal', councilId: council.id, seatId: 'chair-bot', vendor: 'cognition' })).rawToken;
    const outsiderTok = (await hub.auth.issueSeatToken({ workspaceId: 'family', seatId: 'claude-code', vendor: 'anthropic' })).rawToken;

    const mcpCall = async (token: string, name: string, args: Record<string, unknown>) => {
      const r = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const rpc = (await r.json()) as { result?: { content?: Array<{ text?: string }> }; error?: { message?: string } };
      if (rpc.error) throw new Error(rpc.error.message);
      return JSON.parse(rpc.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
    };

    // Seat-scoped attachment auth: allowed vs restricted vs cross-workspace vs vendor/chair/collision restrictions
    const wrongVendorTok = (await hub.auth.issueSeatToken({ workspaceId: 'personal', councilId: council.id, seatId: 'claude-code', vendor: 'openai' })).rawToken;
    const collisionOwnerTok = (await hub.auth.issueSeatToken({ workspaceId: 'personal', seatId: 'claude-code', vendor: 'openai', scopes: ['council:read', 'council:post', 'council:owner'] })).rawToken;
    const foreignChairTok = (await hub.auth.issueSeatToken({ workspaceId: 'personal', seatId: 'claude-code', vendor: 'anthropic', scopes: ['council:read', 'council:chair'] })).rawToken;
    expect((await fetch(`${base}/api/councils/${council.id}/attachments/${imgAtt.id}`)).status).toBe(401);
    expect((await fetch(`${base}/api/councils/${council.id}/attachments/${imgAtt.id}`, { headers: { Authorization: `Bearer ${outsiderTok}` } })).status).toBe(403);
    expect((await fetch(`${base}/api/councils/${council.id}/attachments/${imgAtt.id}`, { headers: { Authorization: `Bearer ${wrongVendorTok}` } })).status).toBe(403);
    expect((await fetch(`${base}/api/councils/${council.id}/attachments/${imgAtt.id}`, { headers: { Authorization: `Bearer ${foreignChairTok}` } })).status).toBe(403);
    expect((await fetch(`${base}/api/councils/${council.id}/attachments/${restrictedAtt.id}`, { headers: { Authorization: `Bearer ${collisionOwnerTok}` } })).status).toBe(403);
    expect((await fetch(`${base}/api/councils/${council.id}/attachments/${restrictedAtt.id}`, { headers: { Authorization: `Bearer ${codexTok}` } })).status).toBe(403);

    // MCP council_read exposes category & safe placeholder; runner downloads & stages images/text cleanly
    const claudeView = await mcpCall(claudeTok, 'council_read', { council_id: council.id, since_cursor: 0 });
    expect(claudeView.category).toBe('ui_design');
    const staged = await downloadCouncilAttachments(claudeTok, council.id, claudeView.untrustedAttachments, fetch, base);
    expect(staged.images).toHaveLength(1);
    expect(staged.textEvidence).toHaveLength(1);
    expect(staged.textEvidence[0].excerpt).toContain('[embedded-image-omitted]');
    expect(compactAttachmentText(Buffer.from('ok'))).toBe('ok');

    const claudeNdjson = buildClaudeVisionStreamInput('Design prompt', staged.images);
    expect(JSON.parse(claudeNdjson).message.content[0].type).toBe('image');
    expect(parseClaudeStreamJsonResult('{"type":"assistant","message":{"content":[{"type":"text","text":"fallback"}]}}\n{"type":"result","result":"{\\"summary\\":\\"ok\\"}"}\n')).toBe('{"summary":"ok"}');

    const tmpCwd = mkdtempSync(join(tmpdir(), 'councilit-runner-stage-'));
    try {
      const files = stageImageAttachments(tmpCwd, staged.images);
      expect(files[0].relPath).toBe('./attachments/image_1.jpg');
      expect(readFileSync(files[0].absPath).subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))).toBe(true);
    } finally {
      rmSync(tmpCwd, { recursive: true, force: true });
    }

    // MCP council_post + council_fetch_details + council_propose_draft round-trip artifact_html
    const p1 = await mcpCall(claudeTok, 'council_post', {
      council_id: council.id, expected_brief_revision: 1, kind: 'proposal', summary: 'Claude local', body: 'Rationale',
      artifact_html: `<div><img src="attachment:${imgAtt.id}"/>Claude Local</div>`,
    });
    const p2 = await mcpCall(codexTok, 'council_post', {
      council_id: council.id, expected_brief_revision: 1, kind: 'proposal', summary: 'Codex local', body: 'Rationale',
      artifact_html: `<div><img src="attachment:${imgAtt.id}"/>Codex Local</div>`,
    });
    expect(p1.accepted).toBe(true);
    expect(p2.accepted).toBe(true);

    const details = await mcpCall(chairTok, 'council_open', {
      council_id: council.id, contribution_ids: [(p1.contribution as { id: string }).id],
    });
    expect((details.items as Array<{ artifactHtml?: string }>)[0]?.artifactHtml).toContain('Claude Local');

    const draft = await mcpCall(chairTok, 'council_propose_draft', {
      council_id: council.id, expected_brief_revision: 1, markdown: '## Local Draft v1',
      artifact_html: `<div><img src="attachment:${imgAtt.id}"/>Chair Local v1</div>`,
      what_could_change: 'User feedback', version_note: 'v1', open_critique_round: true,
    });
    expect((draft.draft as { version?: number })?.version).toBe(1);
    const criticView = await mcpCall(codexTok, 'council_read', { council_id: council.id, since_cursor: 0 });
    expect((criticView.latestDraft as { artifactHtml?: string })?.artifactHtml).toContain('Chair Local v1');
  });
});
