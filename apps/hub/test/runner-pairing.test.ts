import { mkdtempSync, rmSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { loadPairedRunnerConfig, runPairCommand } from '../../runner/src/pair.js';
import { createHubApp, type HubInstance } from '../src/server.js';

function openRunnerWs(wsUrl: string, token: string, workspaceId: string): Promise<{ ws: WebSocket; closed: Promise<{ code: number; reason: string }> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}`, 'X-Runner-Workspace': workspaceId } });
    const closed = new Promise<{ code: number; reason: string }>((res) => ws.once('close', (code, buf) => res({ code, reason: buf.toString() })));
    ws.once('open', () => resolve({ ws, closed }));
    ws.once('error', reject);
  });
}

describe('Milestone 5a Runner 6-Digit Pairing & Revocable Tokens', () => {
  let hub: HubInstance, baseUrl: string, wsUrl: string;
  let mockProfile = { email: 'jeff@example.com', name: 'Jeff' };
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (url.includes('openidconnect.googleapis.com/v1/userinfo')) return new Response(JSON.stringify({ ...mockProfile, email_verified: true }), { status: 200 });
    return new Response('not found', { status: 404 });
  };
  const signIn = async (email: string, name: string) => {
    mockProfile = { email, name };
    const start = await fetch(`${baseUrl}/auth/google/start`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await fetch(`${baseUrl}/auth/google/callback?code=c&state=${state}`, { headers: { Cookie: start.headers.get('set-cookie')!.split(';')[0] }, redirect: 'manual' });
    return cb.headers.getSetCookie().find((c) => c.startsWith('ci_session='))?.split(';')[0] ?? '';
  };

  beforeAll(async () => {
    hub = createHubApp({
      ownerAdminKey: 'owner-secret', runnerSecret: 'legacy-secret', publicBaseUrl: 'https://mcp.councilit.ai',
      googleAuth: { clientId: 'cid', clientSecret: 'csec', fetchImpl: mockFetch, userWorkspaces: { 'jeff@example.com': { workspaces: ['personal', 'family'], isAdmin: true }, 'angel@example.com': ['angel', 'family'] } },
    });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (hub.server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}/ws/runner`;
  });
  afterAll(async () => { await hub.close(); });

  it('pairs via single-use 6-digit code, enforces workspace WS scope, lists tokens safely, and kicks revoked sockets', async () => {
    const jeffCookie = await signIn('jeff@example.com', 'Jeff');
    const angelCookie = await signIn('angel@example.com', 'Angel');
    const postJson = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

    expect((await postJson('/api/runner/pair-code', { workspaceId: 'family' }, { Cookie: angelCookie })).status).toBe(403);
    const genRes = await postJson('/api/runner/pair-code', { workspaceId: 'family' }, { Cookie: jeffCookie });
    expect(genRes.status).toBe(201);
    const gen = (await genRes.json()) as { code: string; workspaceId: string; command: string };
    expect(gen.code).toMatch(/^\d{6}$/);
    expect(gen.command).toBe(`councilit-runner pair ${gen.code} --hub https://mcp.councilit.ai`);

    const pairRes = await postJson('/api/runner/pair', { code: gen.code, label: 'Mac Studio' });
    expect(pairRes.status).toBe(201);
    const paired = (await pairRes.json()) as { runnerToken: string; tokenId: string; workspaceId: string; wsUrl: string; label: string };
    expect(paired.runnerToken.startsWith('ci_runner_')).toBe(true);
    expect(paired.wsUrl).toBe('wss://mcp.councilit.ai/ws/runner');
    expect((await postJson('/api/runner/pair', { code: gen.code })).status).toBe(401);

    expect((await (await openRunnerWs(wsUrl, paired.runnerToken, 'personal')).closed).code).toBe(1008);
    const live = await openRunnerWs(wsUrl, paired.runnerToken, 'family');
    await new Promise((r) => setTimeout(r, 30));
    expect(await (await fetch(`${baseUrl}/health?workspace=family`)).json()).not.toHaveProperty('runnerOnline');
    expect(((await (await fetch(`${baseUrl}/api/capabilities?workspace=family`)).json()) as { runnerOnline: boolean }).runnerOnline).toBe(false);
    expect(((await (await fetch(`${baseUrl}/api/capabilities?workspace=family`, { headers: { Cookie: jeffCookie } })).json()) as { runnerOnline: boolean }).runnerOnline).toBe(true);

    const { tokens } = (await (await fetch(`${baseUrl}/api/runner/tokens?workspace=family`, { headers: { Cookie: jeffCookie } })).json()) as { tokens: Array<Record<string, unknown>> };
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ id: paired.tokenId, workspaceId: 'family', label: 'Mac Studio' });
    expect(tokens[0]).not.toHaveProperty('tokenHash');

    expect((await fetch(`${baseUrl}/api/runner/tokens/${paired.tokenId}`, { method: 'DELETE', headers: { Cookie: jeffCookie } })).status).toBe(200);
    expect((await live.closed).code).toBe(1008);
    expect((await (await openRunnerWs(wsUrl, paired.runnerToken, 'family')).closed).code).toBe(1008);
  });

  it('rate-limits POST /api/runner/pair after 5 attempts per IP (429 on 6th) and persists 0600 paired config via CLI', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ci-pair-'));
    const cfgPath = join(tmpDir, 'runner.json');
    const rlHub = createHubApp({ ownerAdminKey: 'owner-secret', publicBaseUrl: 'https://mcp.councilit.ai' });
    await new Promise<void>((resolve) => rlHub.server.listen(0, '127.0.0.1', () => resolve()));
    const rlUrl = `http://127.0.0.1:${(rlHub.server.address() as AddressInfo).port}`;
    try {
      const { code } = (await (await fetch(`${rlUrl}/api/runner/pair-code`, {
        method: 'POST', headers: { Authorization: 'Bearer owner-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceId: 'personal' }),
      })).json()) as { code: string };
      // Reject plaintext remote HTTP Hub URLs & reject pairing-code collisions without overwriting existing workspace
      await expect(runPairCommand([code, '--hub', 'http://mcp.councilit.ai'], { configPath: cfgPath })).rejects.toThrow(/plaintext/i);
      const future = new Date(Date.now() + 60_000).toISOString();
      expect(await rlHub.store.saveRunnerPairingCode({ codeHash: 'dup-hash', workspaceId: 'personal', createdBy: 'a', expiresAt: future, createdAt: future })).toBe(true);
      expect(await rlHub.store.saveRunnerPairingCode({ codeHash: 'dup-hash', workspaceId: 'family', createdBy: 'b', expiresAt: future, createdAt: future })).toBe(false);
      expect((await rlHub.store.consumeRunnerPairingCode('dup-hash'))?.workspaceId).toBe('personal');
      const saved = await runPairCommand([code, '--hub', 'https://mcp.councilit.ai', '--label', 'Test Studio'], {
        configPath: cfgPath,
        fetchImpl: (url, init) => fetch(String(url).replace('https://mcp.councilit.ai', rlUrl), init),
      });
      expect(saved.runnerToken.startsWith('ci_runner_')).toBe(true);
      expect(saved.hubWsUrl).toBe('wss://mcp.councilit.ai/ws/runner');
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      expect(loadPairedRunnerConfig(cfgPath)).toEqual(saved);

      for (let i = 0; i < 4; i += 1) {
        expect((await fetch(`${rlUrl}/api/runner/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '123456' }) })).status).toBe(401);
      }
      const sixth = await fetch(`${rlUrl}/api/runner/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '123456' }) });
      expect(sixth.status).toBe(429);
      expect(await sixth.json()).toEqual({ error: 'rate_limited' });
    } finally {
      await rlHub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
