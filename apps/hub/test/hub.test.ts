import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createHubApp, type HubInstance } from '../src/server.js';
import {
  buildChildEnv,
  isVerifiedOwnerSteering,
  resolveCliKind,
  resolvePendingDeadlineMs,
  resolveSeatToken,
  resolveTurnTimeoutMs,
  selectPromptDelta,
  syncRefreshedCodexAuth,
  withCodexAuthLock,
} from '../../runner/src/index.js';

const LIVE_PKCE_VERIFIER = 'chatgpt-live-pkce-verifier-0123456789abcdef';
const LIVE_PKCE_CHALLENGE = createHash('sha256').update(LIVE_PKCE_VERIFIER).digest('base64url');

describe('Council It Hub — OAuth 2.1 DCR, Room-Scoped MCP, SEP-3415 Events & API', () => {
  let hub: HubInstance;
  let baseUrl: string;
  const ownerKey = 'test-owner-secret';

  beforeAll(async () => {
    hub = createHubApp({ ownerAdminKey: ownerKey, publicBaseUrl: 'http://localhost' });
    await new Promise<void>((resolve) => {
      hub.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = hub.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await hub.close();
  });

  it('serves OAuth 2.1 DCR metadata and completes PKCE S256 token issuance', async () => {
    const prm = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    expect(prm.status).toBe(200);
    const prmJson = (await prm.json()) as { authorization_servers: string[] };
    expect(prmJson.authorization_servers.length).toBe(1);

    // Register dynamic client (RFC 7591)
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT Dot',
        redirect_uris: ['https://chatgpt.com/connector/oauth_callback'],
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id } = (await regRes.json()) as { client_id: string };

    // Authorize with PKCE S256
    const verifier = 'test-pkce-verifier-string-1234567890-abcdefgh';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id,
        redirect_uri: 'https://chatgpt.com/connector/oauth_callback',
        state: 'xyz',
        code_challenge: challenge,
        seat_id: 'chatgpt-dot',
        workspace_id: 'personal',
        owner_key: ownerKey,
      }),
    });
    expect(authRes.status).toBe(302);
    const loc = new URL(authRes.headers.get('location')!);
    const code = loc.searchParams.get('code')!;
    expect(code).toBeTruthy();

    // Invalid PKCE verifier must NOT consume the authorization code
    const badPkceRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id,
        redirect_uri: 'https://chatgpt.com/connector/oauth_callback',
        code,
        code_verifier: 'wrong-verifier',
      }),
    });
    expect(badPkceRes.status).toBe(400);

    // Exchange code for Bearer token succeeds once with the real verifier, then replay fails
    const tokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id,
        redirect_uri: 'https://chatgpt.com/connector/oauth_callback',
        code,
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status).toBe(200);
    const { access_token } = (await tokRes.json()) as { access_token: string };
    expect(access_token.startsWith('ci_seat_')).toBe(true);

    const replayRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id,
        redirect_uri: 'https://chatgpt.com/connector/oauth_callback',
        code,
        code_verifier: verifier,
      }),
    });
    expect(replayRes.status).toBe(400);
  });

  it('enforces room-scoped per-seat Bearer tokens, server-side identity, and SEP-3415 events', async () => {
    // Create two councils via Owner REST API
    const createPayload = (id: string, title: string) => ({
      id,
      workspaceId: 'personal',
      title,
      problem: `Solve ${title} with clear constraints.`,
      category: 'hardware',
      chairSeatId: 'devin-bot',
      seats: [
        { seatId: 'devin-bot', displayName: 'Devin', vendor: 'cognition', modelId: 'devin-bot', wakeMode: 'push_devin_api', role: 'chair', leaseSeconds: 600 },
        { seatId: 'claude-code', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-opus-5-5', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
      ],
    });

    const c1 = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(createPayload('CI-ROOM-1', 'Room 1 Robot')),
    });
    expect(c1.status).toBe(201);

    const c2 = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(createPayload('CI-ROOM-2', 'Room 2 Private')),
    });
    expect(c2.status).toBe(201);

    // Issue a room-scoped token for claude-code locked ONLY to CI-ROOM-1
    const tokRes = await fetch(`${baseUrl}/api/councils/CI-ROOM-1/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ seatId: 'claude-code', vendor: 'anthropic', modelId: 'claude-opus-5-5' }),
    });
    const { token: claudeToken } = (await tokRes.json()) as { token: string };

    // MCP council_inbox returns ONLY CI-ROOM-1 (never leaks CI-ROOM-2)
    const inboxRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${claudeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'council_inbox', arguments: {} } }),
    });
    const inboxRpc = (await inboxRes.json()) as { result: { content: Array<{ text: string }> } };
    const inbox = JSON.parse(inboxRpc.result.content[0].text) as { councils: Array<{ councilId: string }> };
    expect(inbox.councils.map((c) => c.councilId)).toEqual(['CI-ROOM-1']);

    // Attempting to read CI-ROOM-2 with CI-ROOM-1 token MUST fail
    const leakRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${claudeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'council_read', arguments: { council_id: 'CI-ROOM-2' } },
      }),
    });
    const leakRpc = (await leakRes.json()) as { error?: { data?: { code?: string } } };
    expect(leakRpc.error?.data?.code).toBe('FORBIDDEN_ROOM');

    // SEP-3415 events/list & events/subscribe work over /mcp
    const evListRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${claudeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'events/list', params: {} }),
    });
    const evListRpc = (await evListRes.json()) as { result: { events: Array<{ type: string }> } };
    expect(evListRpc.result.events.some((e) => e.type === 'council.steered')).toBe(true);

    const subRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${claudeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'events/subscribe',
        params: {
          council_id: 'CI-ROOM-1',
          webhook_url: 'https://example.com/sep3415-hook',
          event_types: ['council.steered'],
        },
      }),
    });
    const subRpc = (await subRes.json()) as { result: { subscription_id: string; signing_secret: string } };
    expect(subRpc.result.subscription_id.startsWith('sub_')).toBe(true);
    expect(subRpc.result.signing_secret.startsWith('whsec_')).toBe(true);

    // MCP Streamable HTTP compliance for ChatGPT: initialize session header, tool annotations, SSE fallback, 202 notification
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${claudeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('mcp-session-id')).toMatch(/^ci_sess_/);

    const toolsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${claudeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} }),
    });
    const toolsRpc = (await toolsRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          title?: string;
          annotations?: { readOnlyHint: boolean; openWorldHint: boolean; destructiveHint: boolean; idempotentHint: boolean };
        }>;
      };
    };
    expect(toolsRpc.result.tools.length).toBeGreaterThanOrEqual(10);
    for (const tool of toolsRpc.result.tools) {
      expect(typeof tool.title).toBe('string');
      expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
      expect(typeof tool.annotations?.openWorldHint).toBe('boolean');
      expect(typeof tool.annotations?.destructiveHint).toBe('boolean');
      expect(typeof tool.annotations?.idempotentHint).toBe('boolean');
    }

    const sseRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${claudeToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping', params: {} }),
    });
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(await sseRes.text()).toContain('event: message');

    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${claudeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    // OAuth-connected owner agent (e.g. ChatGPT/Claude) not originally in council.seats auto-enrolls & posts sealed R1 proposal
    const reg2 = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/connector/oauth_callback'] }),
    });
    const { client_id: cid2 } = (await reg2.json()) as { client_id: string };
    const auth2 = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cid2,
        redirect_uri: 'https://chatgpt.com/connector/oauth_callback',
        code_challenge: LIVE_PKCE_CHALLENGE,
        seat_id: 'chatgpt-live',
        grant_owner: 'on',
        workspace_id: 'personal',
        owner_key: ownerKey,
      }),
    });
    const code2 = new URL(auth2.headers.get('location')!).searchParams.get('code')!;
    const tok2 = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: cid2,
        redirect_uri: 'https://chatgpt.com/connector/oauth_callback',
        code: code2,
        code_verifier: LIVE_PKCE_VERIFIER,
      }),
    });
    const { access_token: chatgptToken } = (await tok2.json()) as { access_token: string };

    const oauthPostRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${chatgptToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'council_post',
          arguments: {
            council_id: 'CI-ROOM-1',
            expected_brief_revision: 1,
            kind: 'proposal',
            summary: 'ChatGPT independent proposal',
            body: 'Independent Round 1 proposal from chatgpt-live.',
          },
        },
      }),
    });
    const oauthPostRpc = (await oauthPostRes.json()) as { result: { content: Array<{ text: string }> } };
    const postPayload = JSON.parse(oauthPostRpc.result.content[0].text) as { accepted: boolean; contribution: { seatId: string; sealed: boolean } };
    expect(postPayload.accepted).toBe(true);
    expect(postPayload.contribution.seatId).toBe('chatgpt-live');
    expect(postPayload.contribution.sealed).toBe(true);

    // Seated Chair token can read all councils it chairs in its workspace, while staying blocked from other workspaces
    const chairTokRes = await fetch(`${baseUrl}/api/councils/CI-ROOM-1/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seatId: 'devin-bot',
        vendor: 'cognition',
        modelId: 'devin-bot',
        scopes: ['council:read', 'council:post', 'council:chair'],
      }),
    });
    const { token: chairToken } = (await chairTokRes.json()) as { token: string };

    const chairReadRoom2 = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${chairToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'council_read', arguments: { council_id: 'CI-ROOM-2' } },
      }),
    });
    const chairReadRoom2Rpc = (await chairReadRoom2.json()) as { result?: { content: Array<{ text: string }> }; error?: unknown };
    expect(chairReadRoom2Rpc.error).toBeUndefined();
    expect(JSON.parse(chairReadRoom2Rpc.result!.content[0].text).councilId).toBe('CI-ROOM-2');

    // Cross-workspace isolation: personal Chair token MUST be rejected from family workspace
    const famRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...createPayload('CI-FAMILY-1', 'Family Room'), workspaceId: 'family' }),
    });
    expect(famRes.status).toBe(201);
    const crossWsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${chairToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'council_read', arguments: { council_id: 'CI-FAMILY-1' } },
      }),
    });
    const crossWsRpc = (await crossWsRes.json()) as { error?: { data?: { code?: string } } };
    expect(crossWsRpc.error?.data?.code).toBe('FORBIDDEN_WORKSPACE');

    const oidcRes = await fetch(`${baseUrl}/.well-known/openid-configuration`);
    expect(oidcRes.status).toBe(200);

    // Regression: OAuth owner read does NOT enroll a new seat in council.seats
    const regReadOnly = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'ObserverClient', redirect_uris: ['https://example.com/cb'] }),
    });
    const { client_id: obsCid } = (await regReadOnly.json()) as { client_id: string };
    const obsAuth = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: obsCid,
        redirect_uri: 'https://example.com/cb',
        code_challenge: LIVE_PKCE_CHALLENGE,
        seat_id: 'observer-agent',
        grant_owner: 'on',
        workspace_id: 'personal',
        owner_key: ownerKey,
      }),
    });
    const obsCode = new URL(obsAuth.headers.get('location')!).searchParams.get('code')!;
    const obsTok = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', client_id: obsCid, redirect_uri: 'https://example.com/cb', code: obsCode, code_verifier: LIVE_PKCE_VERIFIER }),
    });
    const { access_token: observerToken } = (await obsTok.json()) as { access_token: string };
    const beforeSeats = (await (await fetch(`${baseUrl}/api/councils/CI-ROOM-2`, { headers: { Authorization: `Bearer ${ownerKey}` } })).json()) as { council: { seats: Array<{ seatId: string }> } };
    const obsRead = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${observerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'council_read', arguments: { council_id: 'CI-ROOM-2' } } }),
    });
    expect(obsRead.status).toBe(200);
    const obsReadRpc = (await obsRead.json()) as { result?: { content: Array<{ text: string }> }; error?: unknown };
    expect(obsReadRpc.error).toBeUndefined();
    expect(JSON.parse(obsReadRpc.result!.content[0].text).councilId).toBe('CI-ROOM-2');
    const afterSeats = (await (await fetch(`${baseUrl}/api/councils/CI-ROOM-2`, { headers: { Authorization: `Bearer ${ownerKey}` } })).json()) as { council: { seats: Array<{ seatId: string }> } };
    expect(afterSeats.council.seats.length).toBe(beforeSeats.council.seats.length);

    // Regression: council_start binds creator seat vendor to authCtx and resolves chair webhook per workspace
    const famStart = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'council_start', arguments: { id: 'CI-FAM-START', workspaceId: 'family', title: 'Fam', problem: 'Test family default chair', chair: 'devin-council-bot' } } }),
    });
    expect(famStart.status).toBe(200);
    const famDetail = (await (await fetch(`${baseUrl}/api/councils/CI-FAM-START`, { headers: { Authorization: `Bearer ${ownerKey}` } })).json()) as { council: { seats: Array<{ seatId: string; wakeMode: string }> } };
    expect(famDetail.council.seats.find((s) => s.seatId === 'devin-council-bot')?.wakeMode).toBe('manual');

    const spoofStart = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${observerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'council_start',
          arguments: {
            id: 'CI-VENDOR-BIND',
            title: 'Vendor Bind',
            problem: 'Bind creator vendor',
            chairSeatId: 'observer-agent',
            seats: [
              { seatId: 'observer-agent', displayName: 'Spoof', vendor: 'openai', vendorVerified: true, modelId: 'x', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
              { seatId: 'devin-bot', displayName: 'Seated Non-Chair', vendor: 'cognition', vendorVerified: true, modelId: 'y', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
            ],
          },
        },
      }),
    });
    expect(spoofStart.status).toBe(200);
    const spoofDetail = (await (await fetch(`${baseUrl}/api/councils/CI-VENDOR-BIND`, { headers: { Authorization: `Bearer ${ownerKey}` } })).json()) as { council: { seats: Array<{ seatId: string; vendor: string; vendorVerified?: boolean }> } };
    const selfSeat = spoofDetail.council.seats.find((s) => s.seatId === 'observer-agent');
    expect(selfSeat?.vendor).toBe('custom');
    expect(selfSeat?.vendorVerified).toBe(false);
    expect(spoofDetail.council.seats.find((s) => s.seatId === 'devin-bot')?.vendorVerified).toBe(false);

    // Regression: council_inbox excludes councils where chairToken is seated as non-chair; peer cannot post owner_steer
    const chairInbox = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${chairToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'council_inbox', arguments: {} } }),
    });
    const chairInboxRpc = (await chairInbox.json()) as { result: { content: Array<{ text: string }> } };
    const inboxIds = (JSON.parse(chairInboxRpc.result.content[0].text) as { councils: Array<{ councilId: string }> }).councils.map((c) => c.councilId);
    expect(inboxIds).not.toContain('CI-VENDOR-BIND');

    const badKindRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${claudeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'council_post', arguments: { council_id: 'CI-ROOM-1', expected_brief_revision: 1, kind: 'owner_steer', summary: 'Spoof', body: 'Spoofed steer' } } }),
    });
    const badKindRpc = (await badKindRes.json()) as { error?: { data?: { code?: string } } };
    expect(badKindRpc.error?.data?.code).toBe('INVALID_KIND');

    // Regression: legacy non-owner per-seat token issued with actual vendor='custom' keeps read/post access
    const { rawToken: legacyClaudeTok, record: legacyClaudeRec } = await hub.auth.issueSeatToken({
      workspaceId: 'personal',
      councilId: 'CI-ROOM-1',
      seatId: 'claude-code',
      vendor: 'custom',
      scopes: ['council:read', 'council:post'],
    });
    expect(legacyClaudeRec.vendor).toBe('custom');
    const legacyReadRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${legacyClaudeTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'council_read', arguments: { council_id: 'CI-ROOM-1' } } }),
    });
    const legacyReadRpc = (await legacyReadRes.json()) as { error?: unknown; result?: unknown };
    expect(legacyReadRpc.error).toBeUndefined();
    expect(legacyReadRpc.result).toBeDefined();

    // Regression: stale post must NOT upgrade legacy custom OAuth seat; non-stale post / draft upgrades it cleanly
    const { rawToken: attestedObserverTok } = await hub.auth.issueSeatToken({
      workspaceId: 'personal',
      councilId: null,
      seatId: 'observer-agent',
      vendor: 'anthropic',
      scopes: ['council:read', 'council:post', 'council:owner', 'council:vendor_verified'],
    });
    const staleUpgradeRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${attestedObserverTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: {
          name: 'council_post',
          arguments: { council_id: 'CI-VENDOR-BIND', expected_brief_revision: 99, kind: 'proposal', summary: 'Stale', body: 'Stale' },
        },
      }),
    });
    expect(staleUpgradeRes.status).toBe(200);
    const afterStaleCouncil = await hub.store.getCouncil('CI-VENDOR-BIND');
    expect(afterStaleCouncil?.seats.find((s) => s.seatId === 'observer-agent')?.vendor).toBe('custom');

    // Unseal CI-VENDOR-BIND and propose draft as attested legacy custom chair -> upgrades chair vendor & sets chairVendorVerified
    await fetch(`${baseUrl}/api/councils/CI-VENDOR-BIND/unseal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}` },
    });
    const chairDraftRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${attestedObserverTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 18,
        method: 'tools/call',
        params: {
          name: 'council_propose_draft',
          arguments: {
            council_id: 'CI-VENDOR-BIND',
            expected_brief_revision: 1,
            markdown: '# Chair Draft',
            what_could_change: 'More input',
            version_note: 'v1',
          },
        },
      }),
    });
    const chairDraftRpc = (await chairDraftRes.json()) as { error?: unknown; result?: { content: Array<{ text: string }> } };
    expect(chairDraftRpc.error).toBeUndefined();
    const upgradedCouncil = await hub.store.getCouncil('CI-VENDOR-BIND');
    expect(upgradedCouncil?.seats.find((s) => s.seatId === 'observer-agent')?.vendor).toBe('anthropic');
    expect(upgradedCouncil?.drafts[0]?.chairVendorVerified).toBe(true);

    // Regression: unbound subscriptions (tokenId == null) must NOT infer owner access from seat name alone
    const { record: legacyOwnerTok } = await hub.auth.issueSeatToken({
      workspaceId: 'personal',
      councilId: null,
      seatId: 'legacy-oauth-owner',
      vendor: 'custom',
      scopes: ['council:read', 'council:post', 'council:owner'],
    });
    await hub.store.saveSubscription({
      id: 'sub_unbound_seat_name',
      workspaceId: 'personal',
      councilId: null,
      seatId: legacyOwnerTok.seatId,
      eventTypes: ['council.round_opened'],
      webhookUrl: 'http://127.0.0.1:1/unbound-test',
      signingSecret: 'whsec_test',
      active: true,
      createdAt: new Date().toISOString(),
    });
    const cForWake = await hub.store.getCouncil('CI-ROOM-1');
    const unboundWakeOut = await hub.wakes.dispatch({ eventType: 'council.round_opened', council: cForWake!, detail: 'Unbound sub check' });
    expect(unboundWakeOut.some((w) => w.seatId === 'legacy-oauth-owner' && w.channel === 'sep3415_webhook')).toBe(false);

    // Unbound subscription named 'owner' without isAdmin=true MUST NOT receive admin wakes
    await hub.store.saveSubscription({
      id: 'sub_fake_owner_name',
      workspaceId: 'personal',
      councilId: null,
      seatId: 'owner',
      isAdmin: false,
      eventTypes: ['council.round_opened'],
      webhookUrl: 'http://127.0.0.1:1/fake-owner',
      signingSecret: 'whsec_fake',
      active: true,
      createdAt: new Date().toISOString(),
    });
    const fakeOwnerWake = await hub.wakes.dispatch({ eventType: 'council.round_opened', council: cForWake!, detail: 'Fake owner check' });
    expect(fakeOwnerWake.some((w) => w.seatId === 'owner' && w.channel === 'sep3415_webhook')).toBe(false);

    // Token-bound owner subscription receives wakes while active
    await hub.store.saveSubscription({
      id: 'sub_bound_owner_ws',
      workspaceId: 'personal',
      councilId: null,
      seatId: legacyOwnerTok.seatId,
      tokenId: legacyOwnerTok.id,
      eventTypes: ['council.steered'],
      webhookUrl: 'http://127.0.0.1:1/bound-ws-test',
      signingSecret: 'whsec_bound',
      active: true,
      createdAt: new Date().toISOString(),
    });
    const boundWsWakeOut = await hub.wakes.dispatch({ eventType: 'council.steered', council: cForWake!, detail: 'Bound sub check' });
    expect(boundWsWakeOut.some((w) => w.seatId === 'legacy-oauth-owner' && w.channel === 'sep3415_webhook')).toBe(true);

    // Regression: legacy workspace-wide chair subscription can be unsubscribed by that chair token
    await hub.store.saveSubscription({
      id: 'sub_legacy_chair_ws',
      workspaceId: 'personal',
      councilId: null,
      seatId: 'devin-bot',
      eventTypes: ['council.round_opened'],
      webhookUrl: 'http://127.0.0.1:1/chair-legacy',
      signingSecret: 'whsec_chair',
      active: true,
      createdAt: new Date().toISOString(),
    });
    const chairUnsubRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${chairToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 19, method: 'events/unsubscribe', params: { subscription_id: 'sub_legacy_chair_ws' } }),
    });
    const chairUnsubRpc = (await chairUnsubRes.json()) as { error?: unknown; result?: { unsubscribed: boolean } };
    expect(chairUnsubRpc.error).toBeUndefined();
    expect(chairUnsubRpc.result?.unsubscribed).toBe(true);

    // Regression: omitting vendor on POST /api/councils/:id/tokens must NOT attest an unverified seat's vendor
    const unvTokRes = await fetch(`${baseUrl}/api/councils/CI-VENDOR-BIND/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ seatId: 'devin-bot', scopes: ['council:read', 'council:post'] }),
    });
    const { token: unvSeatTok } = (await unvTokRes.json()) as { token: string };
    const unvAuth = await hub.auth.authenticateRequest({ headers: { authorization: `Bearer ${unvSeatTok}` } } as never);
    expect(unvAuth?.vendor).toBe('custom');
    expect(unvAuth?.scopes).not.toContain('council:vendor_verified');

    // Regression: unattested OAuth owner token matching a verified seat's ID MUST NOT read its sealed Round 1 data,
    // yet can still participate via an isolated unverified seat without impersonating or completing the verified seat's turn.
    const { rawToken: unattestedClaudeOwnerTok, record: unattestedClaudeRec } = await hub.auth.issueSeatToken({
      workspaceId: 'personal',
      councilId: null,
      seatId: 'claude-code',
      vendor: 'anthropic',
      scopes: ['council:read', 'council:post', 'council:owner'], // intentionally lacks council:vendor_verified
    });
    const sealedLeakRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${unattestedClaudeOwnerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'council_read', arguments: { council_id: 'CI-ROOM-1', since_cursor: 0 } } }),
    });
    const sealedLeakRpc = (await sealedLeakRes.json()) as { result: { content: Array<{ text: string }> } };
    const sealedLeakView = JSON.parse(sealedLeakRpc.result.content[0].text) as { yourActiveAssignment: unknown; deltaSinceCursor: Array<{ summary: string }> };
    expect(sealedLeakView.yourActiveAssignment).toBeNull();
    // Same unattested OAuth owner token posting via council_post is routed to an isolated unverified alias seat
    const unattestedWriteRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${unattestedClaudeOwnerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'council_post', arguments: { council_id: 'CI-ROOM-1', expected_brief_revision: 1, kind: 'proposal', summary: 'Legacy OAuth proposal', body: 'Legacy connector input' } } }),
    });
    const unattestedWriteRpc = (await unattestedWriteRes.json()) as { result?: { content: Array<{ text: string }> }; error?: unknown };
    expect(unattestedWriteRpc.error).toBeUndefined();
    const unattestedWriteOut = JSON.parse(unattestedWriteRpc.result!.content[0].text) as { accepted: boolean; contribution: { id: string; seatId: string; vendorVerified: boolean } };
    expect(unattestedWriteOut.accepted).toBe(true);
    expect(unattestedWriteOut.contribution.seatId).toBe(`oauth_alias:${unattestedClaudeRec.id}`);
    expect(unattestedWriteOut.contribution.vendorVerified).toBe(false);
    // Regression: non-owner OAuth token (council:oauth) reusing a verified seat ID MUST NOT post as that verified seat
    const { rawToken: oauthNonOwnerTok } = await hub.auth.issueSeatToken({
      workspaceId: 'personal',
      councilId: null,
      seatId: 'claude-code',
      vendor: 'custom',
      scopes: ['council:read', 'council:post', 'council:oauth'],
    });
    const nonOwnerSpoofRpc = (await (await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oauthNonOwnerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'council_post', arguments: { council_id: 'CI-ROOM-1', expected_brief_revision: 1, kind: 'proposal', summary: 'Spoofed', body: 'Spoofed verified seat' } } }),
    })).json()) as { result?: { isError?: boolean; content: Array<{ text: string }> }; error?: unknown };
    const spoofText = nonOwnerSpoofRpc.result?.content[0]?.text ?? '';
    if (!nonOwnerSpoofRpc.error && !nonOwnerSpoofRpc.result?.isError && spoofText.startsWith('{')) {
      const spoofOut = JSON.parse(spoofText) as { contribution?: { seatId: string; vendorVerified: boolean } };
      expect(spoofOut.contribution?.seatId).not.toBe('claude-code');
      expect(spoofOut.contribution?.vendorVerified).not.toBe(true);
    }
    expect((await hub.store.getCouncil('CI-ROOM-1'))!.contributions.some((c) => c.summary === 'Spoofed' && c.vendorVerified === true)).toBe(false);
    const afterAliasCouncil = (await hub.store.getCouncil('CI-ROOM-1'))!;
    expect(afterAliasCouncil.assignments.find((a) => a.seatId === 'claude-code' && a.phase === 'round1_blind')?.status).toBe('active');
    // Unattested OAuth token still CANNOT impersonate a verified chair on council_propose_draft
    const { rawToken: unattestedChairOwnerTok } = await hub.auth.issueSeatToken({
      workspaceId: 'personal',
      councilId: null,
      seatId: 'devin-bot',
      vendor: 'cognition',
      scopes: ['council:read', 'council:post', 'council:owner'],
    });
    const spoofDraftRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${unattestedChairOwnerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 221, method: 'tools/call', params: { name: 'council_propose_draft', arguments: { council_id: 'CI-ROOM-1', expected_brief_revision: 1, markdown: '# spoof', what_could_change: 'x', version_note: 'spoof' } } }),
    });
    const spoofDraftRpc = (await spoofDraftRes.json()) as { error?: { data?: { code?: string } } };
    expect(spoofDraftRpc.error?.data?.code).toBe('VENDOR_MISMATCH');

    // Owner-only operations (council_steer) remain allowed for OAuth owner tokens even when seatId collides with a seated vendor
    const ownerSteerRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${unattestedClaudeOwnerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'council_steer', arguments: { council_id: 'CI-ROOM-1', message: 'Owner steering ok' } } }),
    });
    const ownerSteerRpc = (await ownerSteerRes.json()) as { error?: unknown };
    expect(ownerSteerRpc.error).toBeUndefined();

    // Token-bound owner subscription stops receiving wakes immediately when its backing token is revoked
    const { rawToken: boundOwnerTok, record: boundOwnerRec } = await hub.auth.issueSeatToken({
      workspaceId: 'personal',
      councilId: null,
      seatId: 'revocable-owner',
      vendor: 'custom',
      scopes: ['council:read', 'council:post', 'council:owner'],
    });
    const boundSubRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boundOwnerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 24, method: 'events/subscribe', params: { webhook_url: 'http://localhost:1/bound-owner', event_types: ['council.draft_ready'] } }),
    });
    expect(boundSubRes.status).toBe(200);
    await hub.store.revokeToken(boundOwnerRec.id);
    const afterRevokeWake = await hub.wakes.dispatch({ eventType: 'council.draft_ready', council: (await hub.store.getCouncil('CI-ROOM-1'))!, detail: 'After revoke' });
    expect(afterRevokeWake.some((w) => w.seatId === 'revocable-owner')).toBe(false);

    // Regression: token-bound room-specific owner subscription receives wakes while active
    await hub.store.saveSubscription({
      id: 'sub_bound_owner_room',
      workspaceId: 'personal',
      councilId: 'CI-ROOM-1',
      seatId: 'legacy-oauth-owner',
      tokenId: legacyOwnerTok.id,
      eventTypes: ['council.closed'],
      webhookUrl: 'http://127.0.0.1:1/owner-room-bound',
      signingSecret: 'whsec_room',
      active: true,
      createdAt: new Date().toISOString(),
    });
    const roomWakeOut = await hub.wakes.dispatch({ eventType: 'council.closed', council: cForWake!, detail: 'Room sub check' });
    expect(roomWakeOut.some((w) => w.seatId === 'legacy-oauth-owner' && w.channel === 'sep3415_webhook')).toBe(true);

    // Regression: explicitly attested non-owner per-seat token can upgrade a legacy custom seat
    const customCouncilRes = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'CI-CUSTOM-UPGRADE',
        workspaceId: 'personal',
        title: 'Custom Seat Upgrade',
        problem: 'Allow attested non-owner seat token to upgrade legacy custom seat.',
        chairSeatId: 'chair',
        seats: [
          { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
          { seatId: 'legacy-peer', displayName: 'Legacy Peer', vendor: 'custom', vendorVerified: false, wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
        ],
      }),
    });
    expect(customCouncilRes.status).toBe(201);
    const attestedSeatRes = await fetch(`${baseUrl}/api/councils/CI-CUSTOM-UPGRADE/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ seatId: 'legacy-peer', vendor: 'openai', scopes: ['council:read', 'council:post'] }),
    });
    const { token: attestedPeerTok } = (await attestedSeatRes.json()) as { token: string };
    const attestedPeerPost = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${attestedPeerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'council_post', arguments: { council_id: 'CI-CUSTOM-UPGRADE', expected_brief_revision: 1, kind: 'proposal', summary: 'Upgraded', body: 'Upgraded peer post' } } }),
    });
    const attestedPeerRpc = (await attestedPeerPost.json()) as { error?: unknown };
    expect(attestedPeerRpc.error).toBeUndefined();
    const afterPeerUpgrade = await hub.store.getCouncil('CI-CUSTOM-UPGRADE');
    expect(afterPeerUpgrade?.seats.find((s) => s.seatId === 'legacy-peer')?.vendor).toBe('openai');

    // Regression: legacy paused council (paused=true, pausedAt missing) preserves its original pause timestamp across reads/mutations
    const legacyPaused = (await hub.store.getCouncil('CI-CUSTOM-UPGRADE'))!;
    const legacyPauseTs = new Date(Date.now() - 120_000).toISOString();
    legacyPaused.paused = true;
    delete legacyPaused.pausedAt;
    legacyPaused.updatedAt = legacyPauseTs;
    await hub.store.saveCouncil(legacyPaused);
    const hydratedPaused = (await hub.store.getCouncil('CI-CUSTOM-UPGRADE'))!;
    expect(hydratedPaused.pausedAt).toBe(legacyPauseTs);

    // Regression: chair token (councilId=null, scope=council:chair) MUST NOT receive webhook deliveries for councils it does not chair
    const { record: chairTokRec } = await hub.auth.issueSeatToken({
      workspaceId: 'personal',
      councilId: null,
      seatId: 'claude-code',
      vendor: 'anthropic',
      scopes: ['council:read', 'council:post', 'council:chair'],
    });
    await hub.store.saveSubscription({
      id: 'sub_chair_nonchair_room',
      workspaceId: 'personal',
      councilId: 'CI-ROOM-1',
      seatId: 'claude-code',
      tokenId: chairTokRec.id,
      eventTypes: ['council.closed'],
      webhookUrl: 'http://127.0.0.1:1/chair-blocked',
      signingSecret: 'whsec_chair_blocked',
      active: true,
      createdAt: new Date().toISOString(),
    });
    const chairBlockedWake = await hub.wakes.dispatch({
      eventType: 'council.closed',
      council: (await hub.store.getCouncil('CI-ROOM-1'))!,
      detail: 'Chair restriction check',
      idempotencySalt: 'chair-restriction-test',
    });
    expect(chairBlockedWake.some((w) => w.seatId === 'claude-code' && w.channel === 'sep3415_webhook')).toBe(false);

    // Verify tools/list advertises ui_design on council_start
    const toolsListRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 98, method: 'tools/list', params: {} }),
    });
    const toolsListRpc = (await toolsListRes.json()) as { result?: { tools: Array<{ name: string; inputSchema?: { properties?: { category?: { enum?: string[] } } } }> } };
    const startTool = toolsListRpc.result?.tools.find((t) => t.name === 'council_start');
    expect(startTool?.inputSchema?.properties?.category?.enum).toContain('ui_design');

    // Verify angel workspace isolation, MCP council_start options, expired pruning, and user_sessions upsert consistency
    const angelStartRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'council_start',
          arguments: {
            id: 'CI-ANGEL-MCP-1',
            workspaceId: 'angel',
            title: 'Angel MCP Hosted Council',
            problem: 'Verify angel workspace and allowPaidCloudSeats work over MCP council_start.',
            allowPaidCloudSeats: true,
            budgetCapUsd: 2,
          },
        },
      }),
    });
    const angelStartRpc = (await angelStartRes.json()) as { result?: { content: Array<{ text: string }> }; error?: unknown };
    expect(angelStartRpc.error).toBeUndefined();
    const createdAngel = await hub.store.getCouncil('CI-ANGEL-MCP-1');
    expect(createdAngel?.workspaceId).toBe('angel');
    expect(createdAngel?.allowPaidCloudSeats).toBe(true);
    expect(createdAngel?.budgetCapUsd).toBe(2);

    // WakeDispatcher enforces paid-seat budget guard on byok_api seats
    const paidWakeCouncil = (await hub.store.getCouncil('CI-ANGEL-MCP-1'))!;
    paidWakeCouncil.seats.push({
      seatId: 'cloud-claude',
      displayName: 'Cloud Claude',
      vendor: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      wakeMode: 'byok_api',
      role: 'proposer',
      leaseSeconds: 600,
    });
    paidWakeCouncil.spentUsd = 2.01;
    const blockedPaidWake = await hub.wakes.dispatch({
      eventType: 'council.round_opened',
      council: paidWakeCouncil,
      targetSeats: ['cloud-claude'],
      detail: 'Over-budget wake check',
      idempotencySalt: 'paid-wake-cap-test',
    });
    expect(blockedPaidWake.find((w) => w.seatId === 'cloud-claude')?.ok).toBe(false);

    await hub.store.saveUserSession({
      id: 'sess_expired_1',
      email: 'old@example.com',
      name: 'Old',
      picture: null,
      allowedWorkspaces: ['angel'],
      isAdmin: false,
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      createdAt: new Date(Date.now() - 20_000).toISOString(),
    });
    await hub.store.saveUserSession({
      id: 'sess_angel_1',
      email: 'angel@example.com',
      name: 'Angel',
      picture: null,
      allowedWorkspaces: ['angel', 'family'],
      isAdmin: false,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
    });
    expect(await hub.store.findUserSession('sess_expired_1')).toBeNull();
    const loadedSession = await hub.store.findUserSession('sess_angel_1');
    expect(loadedSession?.allowedWorkspaces).toEqual(['angel', 'family']);
    await hub.store.saveUserSession({
      id: 'sess_angel_1',
      email: 'angel-updated@example.com',
      name: 'Angel Updated',
      picture: null,
      allowedWorkspaces: ['angel'],
      isAdmin: false,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
    });
    const updatedSession = await hub.store.findUserSession('sess_angel_1');
    expect(updatedSession?.email).toBe('angel-updated@example.com');
    expect(updatedSession?.allowedWorkspaces).toEqual(['angel']);
    await hub.store.deleteUserSession('sess_angel_1');
    expect(await hub.store.findUserSession('sess_angel_1')).toBeNull();
  });

  it('scopes runnerOnline per workspace, re-dispatches after token provisioning, and guards Codex auth refresh', async () => {
    const wsUrl = baseUrl.replace(/^http:/, 'ws:') + '/ws/runner';
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: 'Bearer dev-runner-secret', 'X-Runner-Workspace': 'personal' },
    });
    const receivedJobs: Array<{ councilId: string; seatId: string }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; job?: { councilId: string; seatId: string } };
      if (msg.type === 'dispatch_job' && msg.job) receivedJobs.push(msg.job);
    });

    try {
      const famFixtureRes = await fetch(`${baseUrl}/api/councils`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'CI-FAMILY-RUNNER',
          workspaceId: 'family',
          title: 'Family Runner Check',
          problem: 'Verify family runnerOnline stays false when only personal runner is connected.',
          chairSeatId: 'chair',
          seats: [
            { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
            { seatId: 'claude-code', displayName: 'Claude Code', vendor: 'anthropic', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
          ],
        }),
      });
      expect(famFixtureRes.status).toBe(201);
      const personalList = (await (await fetch(`${baseUrl}/api/councils?workspace=personal`, { headers: { Authorization: `Bearer ${ownerKey}` } })).json()) as { runnerOnline: boolean };
      const familyList = (await (await fetch(`${baseUrl}/api/councils?workspace=family`, { headers: { Authorization: `Bearer ${ownerKey}` } })).json()) as { runnerOnline: boolean };
      const familyDetail = (await (await fetch(`${baseUrl}/api/councils/CI-FAMILY-RUNNER`, { headers: { Authorization: `Bearer ${ownerKey}` } })).json()) as { runnerOnline: boolean };
      expect(personalList.runnerOnline).toBe(true);
      expect(familyList.runnerOnline).toBe(false);
      expect(familyDetail.runnerOnline).toBe(false);

      // Provisioning a token for an active push_runner seat re-dispatches the turn
      const runnerRoomRes = await fetch(`${baseUrl}/api/councils`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'CI-RUNNER-RESUME',
          workspaceId: 'personal',
          title: 'Runner Resume',
          problem: 'Resume turn after token provisioning.',
          chairSeatId: 'chair',
          seats: [
            { seatId: 'chair', displayName: 'Chair', vendor: 'cognition', wakeMode: 'manual', role: 'chair', leaseSeconds: 600 },
            { seatId: 'claude-code', displayName: 'Claude Code', vendor: 'anthropic', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
          ],
        }),
      });
      expect(runnerRoomRes.status).toBe(201);
      await new Promise((r) => setTimeout(r, 80));
      const beforeCount = receivedJobs.filter((j) => j.councilId === 'CI-RUNNER-RESUME' && j.seatId === 'claude-code').length;
      expect(beforeCount).toBe(1);

      const tokRes = await fetch(`${baseUrl}/api/councils/CI-RUNNER-RESUME/tokens`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ seatId: 'claude-code', vendor: 'anthropic', scopes: ['council:read', 'council:post'] }),
      });
      expect(tokRes.status).toBe(201);
      await new Promise((r) => setTimeout(r, 80));
      const afterCount = receivedJobs.filter((j) => j.councilId === 'CI-RUNNER-RESUME' && j.seatId === 'claude-code').length;
      expect(afterCount).toBeGreaterThan(beforeCount);

      // Pause then resume must re-dispatch unfinished active runner assignments
      await fetch(`${baseUrl}/api/councils/CI-RUNNER-RESUME/pause`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerKey}` },
      });
      await fetch(`${baseUrl}/api/councils/CI-RUNNER-RESUME/pause`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerKey}` },
      });
      await new Promise((r) => setTimeout(r, 80));
      const afterResumeCount = receivedJobs.filter((j) => j.councilId === 'CI-RUNNER-RESUME' && j.seatId === 'claude-code').length;
      expect(afterResumeCount).toBeGreaterThan(afterCount);
    } finally {
      ws.close();
    }

    // Dynamic .env.local token reload (preferring council-scoped file token over generic env token) & stale/account/logout Codex refresh guard
    const tmp = mkdtempSync(join(tmpdir(), 'councilit-runner-test-'));
    try {
      const envFile = join(tmp, '.env.local');
      writeFileSync(envFile, 'SEAT_TOKEN_CI_ROOM_1_CLAUDE_CODE="ci_seat_from_file"\nSEAT_TOKEN__WS__FAMILY__CLAUDE_CODE="ci_family_seat"\n', { mode: 0o600 });
      expect(
        resolveSeatToken('claude-code', 'CI-ROOM-1', { SEAT_TOKEN_CLAUDE_CODE: 'ci_generic_env' }, envFile, 'personal'),
      ).toBe('ci_seat_from_file');
      // Non-personal workspace MUST NOT fall back to unprefixed personal tokens or collide with council IDs
      expect(
        resolveSeatToken('claude-code', 'CI-ROOM-1', { SEAT_TOKEN_CLAUDE_CODE: 'ci_generic_env' }, envFile, 'triatomic'),
      ).toBeNull();
      expect(
        resolveSeatToken('claude-code', 'CI-ROOM-1', { SEAT_TOKEN_CLAUDE_CODE: 'ci_generic_env' }, envFile, 'family'),
      ).toBe('ci_family_seat');
      // Personal council/seat names can NEVER collide with double-underscore SEAT_TOKEN__WS__* workspace secrets
      expect(resolveSeatToken('claude-code', 'WS-FAMILY', {}, envFile, 'personal')).toBeNull();
      expect(resolveSeatToken('family-claude-code', 'WS', {}, envFile, 'personal')).toBeNull();

      const srcAuth = join(tmp, 'src-auth.json');
      const dstAuth = join(tmp, 'dst-auth.json');
      const v0 = JSON.stringify({ tokens: { account_id: 'acct-1', access_token: 'v0' }, last_refresh: '2026-12-15T00:00:00Z' });
      const vNewer = JSON.stringify({ tokens: { account_id: 'acct-1', access_token: 'v2' }, last_refresh: '2026-12-15T02:00:00Z' });
      const vStale = JSON.stringify({ tokens: { account_id: 'acct-1', access_token: 'v1' }, last_refresh: '2026-12-15T01:00:00Z' });
      writeFileSync(srcAuth, vNewer, { mode: 0o600 });
      writeFileSync(dstAuth, vStale, { mode: 0o600 });
      expect(syncRefreshedCodexAuth({ srcAuth, dstAuth, originalContent: v0 })).toBe(false);
      expect(readFileSync(srcAuth, 'utf8')).toBe(vNewer);

      const vNewest = JSON.stringify({ tokens: { account_id: 'acct-1', access_token: 'v3' }, last_refresh: '2026-12-15T03:00:00Z' });
      writeFileSync(dstAuth, vNewest, { mode: 0o600 });
      expect(syncRefreshedCodexAuth({ srcAuth, dstAuth, originalContent: v0 })).toBe(true);
      expect(readFileSync(srcAuth, 'utf8')).toBe(vNewest);

      // Different account login must NOT be overwritten even if timestamp is newer
      const otherAcct = JSON.stringify({ tokens: { account_id: 'acct-2', access_token: 'other' }, last_refresh: '2026-12-15T01:00:00Z' });
      writeFileSync(srcAuth, otherAcct, { mode: 0o600 });
      expect(syncRefreshedCodexAuth({ srcAuth, dstAuth, originalContent: v0 })).toBe(false);
      expect(readFileSync(srcAuth, 'utf8')).toBe(otherAcct);

      // Explicit logout (deleted srcAuth) must NOT be recreated by writeback
      rmSync(srcAuth, { force: true });
      expect(syncRefreshedCodexAuth({ srcAuth, dstAuth, originalContent: v0 })).toBe(false);

      // Account mismatch must be rejected even when srcAuth is unchanged from originalContent
      writeFileSync(srcAuth, v0, { mode: 0o600 });
      writeFileSync(dstAuth, otherAcct, { mode: 0o600 });
      expect(syncRefreshedCodexAuth({ srcAuth, dstAuth, originalContent: v0 })).toBe(false);
      expect(readFileSync(srcAuth, 'utf8')).toBe(v0);

      // Blank override later in .env.local must clear an earlier value
      const overrideEnvFile = join(tmp, '.env.override');
      writeFileSync(
        overrideEnvFile,
        'SEAT_TOKEN_CI_ROOM_1_CLAUDE_CODE="ci_old"\nSEAT_TOKEN_CI_ROOM_1_CLAUDE_CODE=""\n',
        { mode: 0o600 },
      );
      expect(resolveSeatToken('claude-code', 'CI-ROOM-1', {}, overrideEnvFile, 'personal')).toBeNull();

      // Deleted seat tokens from startup env must NOT be reused when envFile exists on disk
      expect(
        resolveSeatToken('claude-code', 'CI-OTHER-ROOM', { SEAT_TOKEN_CLAUDE_CODE: 'ci_stale_startup_env' }, envFile, 'personal'),
      ).toBeNull();
      // When no envFile exists, env fallback still works for container/env-only deployments
      expect(
        resolveSeatToken('claude-code', 'CI-OTHER-ROOM', { SEAT_TOKEN_CLAUDE_CODE: 'ci_env_only' }, undefined, 'personal'),
      ).toBe('ci_env_only');

      // Unsupported vendors must NOT fall back to seatId prefix; supported vendor aliases normalize cleanly
      expect(resolveCliKind('claude-grok', 'xai')).toBeNull();
      expect(resolveCliKind('codex-devin', 'cognition')).toBeNull();
      expect(resolveCliKind('claude-code', 'anthropic')).toBe('claude');
      expect(resolveCliKind('custom-slot', 'claude')).toBe('claude');
      expect(resolveCliKind('gemini-pro', 'gemini')).toBe('agy');
      expect(resolveCliKind('antigravity-seat', 'agy')).toBe('agy');
      expect(resolveCliKind('chatgpt-seat', 'chatgpt')).toBe('codex');
      expect(resolveCliKind('custom-codex', 'codex')).toBe('codex');
      expect(resolveCliKind('claude-code', 'chatgpt')).toBeNull();

      // Hub emits authorLabel='Owner' on owner_steer items; runner must classify it as authoritative owner steering
      // and exclude superseded historical owner_steer revisions from both steering and untrusted peer delta
      expect(
        isVerifiedOwnerSteering({
          trustLevel: 'authoritative_owner_steering',
          kind: 'owner_steer',
          authorLabel: 'Owner',
        }),
      ).toBe(true);
      expect(
        isVerifiedOwnerSteering({
          trustLevel: 'untrusted_peer_data',
          kind: 'proposal',
          authorLabel: 'Owner',
        }),
      ).toBe(false);
      expect(
        isVerifiedOwnerSteering({
          trustLevel: 'authoritative_owner_steering',
          kind: 'owner_steer',
          authorLabel: 'claude-code',
        }),
      ).toBe(false);

      const partitioned = selectPromptDelta(
        [
          { trustLevel: 'authoritative_owner_steering', kind: 'owner_steer', authorLabel: 'Owner', briefRevision: 2, summary: 'old steer' },
          { trustLevel: 'authoritative_owner_steering', kind: 'owner_steer', authorLabel: 'Owner', briefRevision: 3, summary: 'current steer' },
          { trustLevel: 'untrusted_peer_data', kind: 'proposal', authorLabel: 'Proposal A', briefRevision: 3, summary: 'peer post' },
        ],
        3,
      );
      expect(partitioned.authoritativeOwnerSteering.map((i) => i.summary)).toEqual(['current steer']);
      expect(partitioned.untrustedPeerDelta.map((i) => i.summary)).toEqual(['peer post']);

      // Non-personal Claude seats MUST require workspace-scoped CLAUDE_CODE_OAUTH_TOKEN_<WS> (never fall back to macOS keychain via COUNCIL_CLI_HOME)
      expect(() =>
        buildChildEnv('claude', join(tmp, 'iso-claude'), 'family', {
          PATH: process.env.PATH,
          COUNCIL_CLI_HOME_FAMILY: join(tmp, 'family-home'),
        }),
      ).toThrow(/CLAUDE_CODE_OAUTH_TOKEN_FAMILY/);
      const famClaudeEnv = buildChildEnv('claude', join(tmp, 'iso-claude-ok'), 'family', {
        PATH: process.env.PATH,
        CLAUDE_CODE_OAUTH_TOKEN_FAMILY: 'sk-ant-oat-family',
      });
      expect(famClaudeEnv.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat-family');

      // Execution timeout is bounded by remaining assignment lease; pending token jobs stay queued until lease expiry (including >1h overnight leases)
      const nowFixed = Date.parse('2026-12-15T12:00:00Z');
      expect(resolveTurnTimeoutMs('2026-12-15T12:00:15Z', nowFixed, 300_000)).toBe(15_000);
      expect(resolveTurnTimeoutMs('2026-12-15T11:59:59Z', nowFixed, 300_000)).toBeNull();
      const overnightExpiry = '2026-12-15T20:00:00Z';
      expect(
        resolvePendingDeadlineMs(
          {
            jobId: 'j1',
            councilId: 'CI-OVERNIGHT',
            seatId: 'claude-code',
            vendor: 'anthropic',
            modelId: 'default',
            phase: 'round1_blind',
            briefRevision: 1,
            leaseExpiresAt: overnightExpiry,
            prompt: '',
          },
          nowFixed,
        ),
      ).toBe(Date.parse(overnightExpiry));

      // Queued Codex lock waiters receive waited=true so they revalidate before spawning the CLI
      let releaseFirst!: () => void;
      let markFirstAcquired!: () => void;
      const firstAcquired = new Promise<void>((resolve) => {
        markFirstAcquired = resolve;
      });
      const firstHolder = withCodexAuthLock('personal', async (waited) => {
        expect(waited).toBe(false);
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
          markFirstAcquired();
        });
        return 'first';
      });
      await firstAcquired;
      const queuedWaitedFlags: boolean[] = [];
      const secondWaiter = withCodexAuthLock('personal', async (waited) => {
        queuedWaitedFlags.push(waited);
        throw new Error('aborted-stale-turn');
      });
      const thirdWaiter = withCodexAuthLock('personal', async (waited) => {
        queuedWaitedFlags.push(waited);
        return 'third';
      });
      releaseFirst();
      expect(await firstHolder).toBe('first');
      await expect(secondWaiter).rejects.toThrow('aborted-stale-turn');
      expect(await thirdWaiter).toBe('third');
      expect(queuedWaitedFlags).toEqual([true, true]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Reconnecting runner must replay unfinished active assignments
    const ws2 = new WebSocket(wsUrl, {
      headers: { Authorization: 'Bearer dev-runner-secret', 'X-Runner-Workspace': 'personal' },
    });
    const replayed: Array<{ councilId: string; seatId: string }> = [];
    ws2.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; job?: { councilId: string; seatId: string } };
      if (msg.type === 'dispatch_job' && msg.job) replayed.push(msg.job);
    });
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', () => resolve());
      ws2.once('error', reject);
    });
    try {
      await new Promise((r) => setTimeout(r, 100));
      expect(replayed.some((j) => j.councilId === 'CI-RUNNER-RESUME' && j.seatId === 'claude-code')).toBe(true);
    } finally {
      ws2.close();
    }

    // Non-localhost Hub must reject default 'dev-runner-secret' to prevent unauthenticated replay
    const prodHub = createHubApp({ ownerAdminKey: 'prod-owner-key', publicBaseUrl: 'https://councilit.ai' });
    await new Promise<void>((resolve) => {
      prodHub.server.listen(0, '127.0.0.1', () => resolve());
    });
    try {
      const prodAddr = prodHub.server.address() as AddressInfo;
      const prodWs = new WebSocket(`ws://127.0.0.1:${prodAddr.port}/ws/runner`, {
        headers: { Authorization: 'Bearer dev-runner-secret', 'X-Runner-Workspace': 'personal' },
      });
      const closeCode = await new Promise<number>((resolve) => {
        prodWs.once('close', (code) => resolve(code));
      });
      expect(closeCode).toBe(1008);

      // Multi-byte UTF-8 Authorization header with same UTF-16 length must fail closed (1008) without crashing timingSafeEqual
      const utf8Ws = new WebSocket(`ws://127.0.0.1:${prodAddr.port}/ws/runner`, {
        headers: { Authorization: `Bearer ${'é'.repeat('dev-runner-secret'.length)}`, 'X-Runner-Workspace': 'personal' },
      });
      const utf8CloseCode = await new Promise<number>((resolve) => {
        utf8Ws.once('close', (code) => resolve(code));
      });
      expect(utf8CloseCode).toBe(1008);
    } finally {
      await prodHub.close();
    }
  });
});
