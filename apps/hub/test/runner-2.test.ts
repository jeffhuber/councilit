import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  buildClaudeVisionStreamInput,
  buildSeatCliArgs,
  compactAttachmentText,
  downloadCouncilAttachments,
  isExecutableInPath,
  probeLocalCapabilities,
  resolveJobToken,
  RUNNER_VERSION,
} from '../../runner/src/index.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

async function mcpCall(baseUrl: string, token: string, toolName: string, args: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } }),
  });
  const rpc = res.ok ? ((await res.json()) as { result?: { content?: Array<{ text?: string }> }; error?: { data?: { code?: string } } }) : undefined;
  return { status: res.status, rpc };
}

describe('Milestone 5a Runner 2.0: Ephemeral Per-Turn Tokens & Capability Handshake', () => {
  let hub: HubInstance | null = null;
  const openSockets: WebSocket[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const ws of openSockets.splice(0)) if (ws.readyState <= WebSocket.OPEN) ws.close();
    if (hub) { await hub.close(); hub = null; }
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('mints single-use assignment-bound ephemeral tokens over WSS and rejects mismatched, reused, or expired tokens', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', runnerSecret: 'runner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const port = (hub.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/runner`, { headers: { Authorization: 'Bearer runner-secret', 'X-Runner-Workspace': 'personal' } });
    openSockets.push(ws);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    const jobPromise = new Promise<{ type: string; job: { councilId: string; assignmentId?: string; ephemeralToken?: string } }>((resolve) => ws.once('message', (raw) => resolve(JSON.parse(raw.toString('utf8')))));

    const createRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST', headers: { Authorization: 'Bearer owner-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'CI-EPH-1', workspaceId: 'personal', title: 'Ephemeral Token Test', problem: 'Verify single-use per-turn runner token enforcement.', chairSeatId: 'chair-manual',
        seats: [
          { seatId: 'chair-manual', displayName: 'Chair', vendor: 'openai', wakeMode: 'manual', role: 'chair' },
          { seatId: 'claude-code', displayName: 'Claude Code', vendor: 'anthropic', wakeMode: 'push_runner', role: 'proposer' },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as { council: { handoffTrace: Array<{ detail: string }> } };
    const msg = await jobPromise;
    expect(msg.type).toBe('dispatch_job');
    expect(msg.job.ephemeralToken).toMatch(/^ci_seat_/);
    expect(msg.job.assignmentId).toBeTruthy();
    expect(JSON.stringify(createdJson.council.handoffTrace)).not.toContain(msg.job.ephemeralToken!);
    const token = msg.job.ephemeralToken!, asgnId = msg.job.assignmentId!;
    expect((await mcpCall(baseUrl, token, 'council_read', { council_id: 'CI-EPH-1' })).status).toBe(200);
    expect((await mcpCall(baseUrl, token, 'council_ask_owner', { council_id: 'CI-EPH-1', question: 'Bypass?' })).rpc?.error?.data?.code).toBe('FORBIDDEN_ASSIGNMENT');
    const subRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'events/subscribe', params: { council_id: 'CI-EPH-1', webhook_url: 'http://127.0.0.1:9999/hook' } }),
    });
    expect(((await subRes.json()) as { error?: { data?: { code?: string } } }).error?.data?.code).toBe('FORBIDDEN_ASSIGNMENT');
    expect((await mcpCall(baseUrl, token, 'council_post', { council_id: 'CI-EPH-1', expected_brief_revision: 1, kind: 'proposal', summary: 'No asgn', body: 'Blocked.' })).rpc?.error?.data?.code).toBe('FORBIDDEN_ASSIGNMENT');
    expect((await mcpCall(baseUrl, token, 'council_post', { council_id: 'CI-EPH-1', assignment_id: 'asgn_wrong', expected_brief_revision: 1, kind: 'proposal', summary: 'Wrong', body: 'Blocked.' })).rpc?.error?.data?.code).toBe('FORBIDDEN_ASSIGNMENT');

    // Re-dispatch revokes prior ephemeral token for the same assignment
    const reJobPromise = new Promise<{ job: { ephemeralToken?: string } }>((resolve) => ws.once('message', (raw) => resolve(JSON.parse(raw.toString('utf8')))));
    const currentCouncil = (await store.getCouncil('CI-EPH-1'))!;
    await hub.wakes.dispatch({ eventType: 'council.round_opened', council: currentCouncil, targetSeats: ['claude-code'], detail: 'Replay', force: true, runnerOnly: true });
    const freshToken = (await reJobPromise).job.ephemeralToken!;
    expect(freshToken).not.toBe(token);
    expect((await mcpCall(baseUrl, token, 'council_read', { council_id: 'CI-EPH-1' })).status).toBe(401);

    // Concurrent council_post with same ephemeral token is atomic (at most one succeeds)
    const [p1, p2] = await Promise.all([
      mcpCall(baseUrl, freshToken, 'council_post', { council_id: 'CI-EPH-1', assignment_id: asgnId, expected_brief_revision: 1, kind: 'proposal', summary: 'Valid 1', body: 'Proposal 1.' }),
      mcpCall(baseUrl, freshToken, 'council_post', { council_id: 'CI-EPH-1', assignment_id: asgnId, expected_brief_revision: 1, kind: 'proposal', summary: 'Valid 2', body: 'Proposal 2.' }),
    ]);
    const acceptedCount = [p1, p2].filter((r) => r.status === 200 && !r.rpc?.error && JSON.parse(r.rpc?.result?.content?.[0]?.text ?? '{}').accepted === true).length;
    expect(acceptedCount).toBe(1);
    expect((await mcpCall(baseUrl, freshToken, 'council_read', { council_id: 'CI-EPH-1' })).status).toBe(401);

    // Unverified custom seat does not elevate to vendorVerified; steering supersedes bound assignment and blocks reads
    const unverifiedJob = new Promise<{ job: { assignmentId?: string; ephemeralToken?: string } }>((resolve) => ws.once('message', (raw) => resolve(JSON.parse(raw.toString('utf8')))));
    await fetch(`${baseUrl}/api/councils`, {
      method: 'POST', headers: { Authorization: 'Bearer owner-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'CI-UNVER-1', workspaceId: 'personal', title: 'Unverified Seat', problem: 'Ensure vendorVerified=false stays unverified.', chairSeatId: 'chair-m',
        seats: [
          { seatId: 'chair-m', displayName: 'Chair', vendor: 'openai', wakeMode: 'manual', role: 'chair' },
          { seatId: 'claude-u', displayName: 'Claude U', vendor: 'anthropic', vendorVerified: false, wakeMode: 'push_runner', role: 'proposer' },
        ],
      }),
    });
    const uv = (await unverifiedJob).job;
    const uvPost = await mcpCall(baseUrl, uv.ephemeralToken!, 'council_post', {
      council_id: 'CI-UNVER-1', assignment_id: uv.assignmentId, expected_brief_revision: 1, kind: 'proposal', summary: 'Unverified', body: 'Body.',
    });
    expect(JSON.parse(uvPost.rpc?.result?.content?.[0]?.text ?? '{}').contribution?.vendorVerified).toBe(false);
    // Unsealed/superseded assignment token fails closed even before expiresAt
    const superseded = await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: 'CI-UNVER-1', seatId: 'claude-u', vendor: 'custom',
      assignmentId: uv.assignmentId!, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect((await mcpCall(baseUrl, superseded.rawToken, 'council_read', { council_id: 'CI-UNVER-1' })).rpc?.error?.data?.code).toBe('FORBIDDEN_ASSIGNMENT');

    const expired = await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: 'CI-EPH-1', seatId: 'claude-code', vendor: 'anthropic',
      assignmentId: asgnId, expiresAt: new Date(Date.now() - 5_000).toISOString(),
    });
    expect(await store.findTokenById(expired.record.id)).toBeNull();
    expect((await mcpCall(baseUrl, expired.rawToken, 'council_read', { council_id: 'CI-EPH-1' })).status).toBe(401);
  });

  it('populates workspace-scoped runnerStatus from runner_hello while hiding it from unauthenticated callers and other workspaces', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({
      store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', runnerSecret: 'runner-secret',
      googleAuth: {
        clientId: 'gid', clientSecret: 'gsec', sessionSecret: 'test-session-secret',
        userWorkspaces: { 'owner@example.com': { workspaces: ['personal', 'family'], isAdmin: true }, 'angel@example.com': ['angel'] },
        fetchImpl: async (url) => new Response(JSON.stringify(
          String(url).includes('oauth2.googleapis.com/token')
            ? { access_token: 'gtok' }
            : { email: 'angel@example.com', email_verified: true, name: 'Angel' },
        ), { status: 200 }),
      },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const port = (hub.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const startRes = await fetch(`${baseUrl}/auth/google/start`, { redirect: 'manual' });
    const state = new URL(startRes.headers.get('location')!).searchParams.get('state')!;
    const cbRes = await fetch(`${baseUrl}/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: startRes.headers.get('set-cookie')?.split(';')[0] ?? '' }, redirect: 'manual',
    });
    const angelCookie = (cbRes.headers.getSetCookie?.() ?? [cbRes.headers.get('set-cookie') ?? ''])
      .find((c) => c.startsWith('ci_session='))?.split(';')[0] ?? '';

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/runner`, { headers: { Authorization: 'Bearer runner-secret', 'X-Runner-Workspace': 'personal' } });
    openSockets.push(ws);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    ws.send(JSON.stringify({
      type: 'runner_hello', version: RUNNER_VERSION, hostname: 'mac-studio.local', workspaceId: 'personal',
      capabilities: { claude: true, agy: true, codex: false, ollama: true, ollamaModels: ['qwen2.5:14b'] },
    }));
    await new Promise((r) => setTimeout(r, 50));

    const unauthCaps = (await (await fetch(`${baseUrl}/api/capabilities?workspace=personal`)).json()) as Record<string, unknown>;
    expect(unauthCaps.runnerOnline).toBe(false);
    expect('runnerStatus' in unauthCaps).toBe(false);

    const ownerCaps = (await (await fetch(`${baseUrl}/api/capabilities?workspace=personal`, { headers: { Authorization: 'Bearer owner-secret' } })).json()) as { runnerOnline: boolean; runnerStatus: Record<string, unknown> };
    expect(ownerCaps.runnerOnline).toBe(true);
    expect(ownerCaps.runnerStatus).toMatchObject({
      online: true, version: RUNNER_VERSION, hostname: 'mac-studio.local',
      capabilities: { claude: true, agy: true, codex: false, ollama: true, ollamaModels: ['qwen2.5:14b'] },
    });

    for (const q of ['', '?workspace=personal']) {
      const angelCaps = (await (await fetch(`${baseUrl}/api/capabilities${q}`, { headers: { Cookie: angelCookie } })).json()) as { runnerOnline: boolean; runnerStatus: { online: boolean; capabilities: unknown } };
      expect(angelCaps.runnerOnline).toBe(false);
      expect(angelCaps.runnerStatus).toMatchObject({ online: false, capabilities: null });
    }

    // Oversized frame (> 64 KB) terminates socket cleanly without crashing the Hub
    ws.send('x'.repeat(70_000));
    await new Promise((r) => setTimeout(r, 50));
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
    const afterClose = (await (await fetch(`${baseUrl}/api/capabilities?workspace=personal`, { headers: { Authorization: 'Bearer owner-secret' } })).json()) as { runnerOnline: boolean; runnerStatus: { online: boolean; capabilities: unknown } };
    expect(afterClose.runnerOnline).toBe(false);
    expect(afterClose.runnerStatus).toMatchObject({ online: false, capabilities: null });
  });

  it('prefers ephemeralToken in resolveJobToken and probes local CLI + loopback Ollama capabilities safely', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'councilit-runner2-'));
    tempDirs.push(tmpDir);
    const envFile = join(tmpDir, '.env.local');
    writeFileSync(envFile, 'SEAT_TOKEN_CLAUDE_CODE=ci_seat_from_env_file\n');

    expect(resolveJobToken({ seatId: 'claude-code', councilId: 'CI-1', ephemeralToken: ' ci_seat_eph_1 ' }, 'personal', {}, envFile))
      .toEqual({ token: 'ci_seat_eph_1', isEphemeral: true });
    expect(resolveJobToken({ seatId: 'claude-code', councilId: 'CI-1' }, 'personal', {}, envFile))
      .toEqual({ token: 'ci_seat_from_env_file', isEphemeral: false });

    const binDir = join(tmpDir, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'claude'), '#!/bin/sh\nexit 0\n'); chmodSync(join(binDir, 'claude'), 0o755);
    writeFileSync(join(binDir, 'codex'), 'not executable'); chmodSync(join(binDir, 'codex'), 0o644);
    mkdirSync(join(binDir, 'agy'));
    expect([isExecutableInPath('claude', binDir), isExecutableInPath('codex', binDir), isExecutableInPath('agy', binDir)]).toEqual([true, false, false]);
    const caps = await probeLocalCapabilities({
      pathEnv: binDir, ollamaHost: 'http://127.0.0.1:11434',
      fetchTagsImpl: async () => ({ status: 200, body: JSON.stringify({ models: [{ name: 'qwen2.5:14b' }, { name: 'qwen3:cloud' }, { name: 'llama3-cloud' }, { name: 'llama3.3:70b' }, { name: 'qwen2.5:14b' }] }) }),
    });
    expect(caps).toEqual({ claude: true, agy: false, codex: false, ollama: true, ollamaModels: ['qwen2.5:14b', 'llama3.3:70b'] });
    const unreachable = await probeLocalCapabilities({ pathEnv: binDir, ollamaHost: 'http://127.0.0.1:11434', fetchTagsImpl: async () => { throw new Error('ECONNREFUSED'); } });
    expect(unreachable).toEqual({ claude: true, agy: false, codex: false, ollama: false, ollamaModels: [] });
  });

  it('unlocks read-only web search & thorough flags on local CLIs, preserves >30k text, and stages raw PDFs for claude/agy (M12.5d-1)', async () => {
    const claudeWeb = buildSeatCliArgs('claude', { hasRichMedia: true, allowWebGrounding: true, thorough: true });
    expect(claudeWeb[claudeWeb.indexOf('--tools') + 1]).toBe('WebSearch');
    expect(claudeWeb).toContain('--allowedTools');
    expect(claudeWeb).not.toContain('Read');
    expect(claudeWeb).not.toContain('WebFetch');

    const claudeConf = buildSeatCliArgs('claude', { hasRichMedia: false, allowWebGrounding: false });
    expect(claudeConf[claudeConf.indexOf('--tools') + 1]).toBe('');
    expect(claudeConf).not.toContain('--allowedTools');

    const codexWeb = buildSeatCliArgs('codex', { allowWebGrounding: true, isolatedCwd: '/tmp/x' });
    expect(codexWeb).toContain('web_search="live"');
    const codexConf = buildSeatCliArgs('codex', { allowWebGrounding: false, isolatedCwd: '/tmp/x' });
    expect(codexConf).toContain('web_search="disabled"');

    const agyThorough = buildSeatCliArgs('agy', { hasStagedFiles: true, thorough: true });
    expect(agyThorough[agyThorough.indexOf('--effort') + 1]).toBe('high');

    // Text attachments up to 500k are preserved (no 30k truncation)
    const bigText = Buffer.from('X'.repeat(60_000), 'utf8');
    expect(compactAttachmentText(bigText).length).toBe(60_000);

    // Raw PDF downloaded only when preferRawPdf=true AND Hub explicitly marks allowRawPdf=true (never email-intake)
    const fetchedUrls: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      fetchedUrls.push(String(url));
      return new Response(Buffer.from('%PDF-1.4\nbody'), { status: 200 });
    };
    const rawStaged = await downloadCouncilAttachments('tok', 'CI-1', [{ id: 'att_1234abcd', filename: 'spec.pdf', mimeType: 'application/pdf', placeholder: 'attachment:att_1234abcd', allowRawPdf: true }], mockFetch, 'http://localhost:8787', true);
    expect(fetchedUrls[0]).toBe('http://localhost:8787/api/councils/CI-1/attachments/att_1234abcd');
    expect(rawStaged.documents?.length).toBe(1);
    const streamPayload = JSON.parse(buildClaudeVisionStreamInput('Analyze', [], rawStaged.documents)) as { message: { content: Array<{ type: string }> } };
    expect(streamPayload.message.content.some((b) => b.type === 'document')).toBe(true);

    const emailPdfStaged = await downloadCouncilAttachments('tok', 'CI-1', [{ id: 'att_1234abcd', filename: 'email.pdf', mimeType: 'application/pdf', placeholder: 'attachment:att_1234abcd', allowRawPdf: false }], mockFetch, 'http://localhost:8787', true);
    expect(fetchedUrls[1]).toBe('http://localhost:8787/api/councils/CI-1/attachments/att_1234abcd?format=text');
    expect(emailPdfStaged.documents?.length).toBe(0);
    expect(emailPdfStaged.textEvidence.length).toBe(1);
  });
});
