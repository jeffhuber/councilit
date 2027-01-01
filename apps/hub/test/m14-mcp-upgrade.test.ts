import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HUB_VERSION,
  MCP_TOOL_CATALOG_VERSION,
  MCP_TOOLS,
  parseSessionCatalogVersion,
} from '../src/mcp.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

function parseSseFrames(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n\n')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0 && !chunk.startsWith(':'))
    .map((chunk) => {
      const dataLine = chunk.split('\n').find((line) => line.startsWith('data: '));
      if (!dataLine) throw new Error(`Missing data line in SSE chunk: ${chunk}`);
      return JSON.parse(dataLine.slice('data: '.length)) as Record<string, unknown>;
    });
}

describe('M14.4: MCP client upgrade metadata and notifications/tools/list_changed', () => {
  let hub: HubInstance | null = null;

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  async function startHub() {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'https://mcp.councilit.ai', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  }

  it('parses catalog versions from minted session IDs and treats legacy/malformed IDs as unknown', () => {
    expect(MCP_TOOL_CATALOG_VERSION).toMatch(/^[a-f0-9]{12}$/);
    expect(parseSessionCatalogVersion(`ci_sess_${MCP_TOOL_CATALOG_VERSION}_12345678-90a`)).toBe(MCP_TOOL_CATALOG_VERSION);
    expect(parseSessionCatalogVersion('ci_sess_000000000000_abcdef123456')).toBe('000000000000');
    expect(parseSessionCatalogVersion('ci_sess_abcdef123456')).toBeNull();
    expect(parseSessionCatalogVersion('ci_sess_12345678-90a')).toBeNull();
    expect(parseSessionCatalogVersion(undefined)).toBeNull();
    expect(parseSessionCatalogVersion('')).toBeNull();
    expect(parseSessionCatalogVersion('ci_sess_000000000000_bad\r\ninject')).toBeNull();
  });

  it('returns upgrade metadata on initialize and tools/list with version headers', async () => {
    const baseUrl = await startHub();

    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner-secret',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('x-council-it-version')).toBe(HUB_VERSION);
    expect(initRes.headers.get('x-mcp-tool-catalog-version')).toBe(MCP_TOOL_CATALOG_VERSION);
    expect(initRes.headers.get('mcp-protocol-version')).toBe('2025-06-18');
    const sessionId = initRes.headers.get('mcp-session-id');
    expect(sessionId).toMatch(new RegExp(`^ci_sess_${MCP_TOOL_CATALOG_VERSION}_[a-f0-9-]{12}$`));
    expect(parseSessionCatalogVersion(sessionId ?? undefined)).toBe(MCP_TOOL_CATALOG_VERSION);

    const initRpc = (await initRes.json()) as {
      result: {
        protocolVersion: string;
        serverInfo: { name: string; version: string; title: string };
        capabilities: {
          tools: { listChanged: boolean };
          experimental: { catalog: { version: string; toolCount: number } };
        };
      };
    };
    expect(initRpc.result.protocolVersion).toBe('2025-06-18');
    expect(initRpc.result.serverInfo).toEqual({ name: 'councilit-hub', version: HUB_VERSION, title: 'Council It Hub' });
    expect(initRpc.result.capabilities.tools.listChanged).toBe(true);
    expect(initRpc.result.capabilities.experimental.catalog).toEqual({
      version: MCP_TOOL_CATALOG_VERSION,
      toolCount: MCP_TOOLS.length,
    });

    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner-secret',
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Mcp-Session-Id': 'ci_sess_000000000000_abcdef123456',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('x-council-it-version')).toBe(HUB_VERSION);
    expect(listRes.headers.get('x-mcp-tool-catalog-version')).toBe(MCP_TOOL_CATALOG_VERSION);
    expect(parseSessionCatalogVersion(listRes.headers.get('mcp-session-id') ?? undefined)).toBe(MCP_TOOL_CATALOG_VERSION);

    const listRpc = (await listRes.json()) as {
      result: {
        tools: Array<{ name: string }>;
        _meta: { serverVersion: string; toolCatalogVersion: string; toolCount: number };
      };
    };
    expect(listRpc.result.tools).toHaveLength(MCP_TOOLS.length);
    expect(listRpc.result._meta).toEqual({
      serverVersion: HUB_VERSION,
      toolCatalogVersion: MCP_TOOL_CATALOG_VERSION,
      toolCount: MCP_TOOLS.length,
    });
  });

  it('emits notifications/tools/list_changed once on SSE POST for stale and legacy sessions and rotates Mcp-Session-Id', async () => {
    const baseUrl = await startHub();
    const staleCatalog = MCP_TOOL_CATALOG_VERSION === '000000000000' ? '111111111111' : '000000000000';
    const staleSessionId = `ci_sess_${staleCatalog}_12345678-90a`;

    const staleRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner-secret',
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Mcp-Session-Id': staleSessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping', params: {} }),
    });
    expect(staleRes.status).toBe(200);
    expect(staleRes.headers.get('content-type')).toContain('text/event-stream');
    const rotatedSessionId = staleRes.headers.get('mcp-session-id');
    expect(rotatedSessionId).toBeTruthy();
    expect(rotatedSessionId).not.toBe(staleSessionId);
    expect(parseSessionCatalogVersion(rotatedSessionId ?? undefined)).toBe(MCP_TOOL_CATALOG_VERSION);

    const staleFrames = parseSseFrames(await staleRes.text());
    expect(staleFrames).toEqual([
      { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
      { jsonrpc: '2.0', id: 10, result: {} },
    ]);

    // Follow-up request with rotated session ID does not re-emit list_changed
    const freshRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner-secret',
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Mcp-Session-Id': rotatedSessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping', params: {} }),
    });
    expect(freshRes.status).toBe(200);
    expect(freshRes.headers.get('mcp-session-id')).toBe(rotatedSessionId);
    expect(parseSseFrames(await freshRes.text())).toEqual([{ jsonrpc: '2.0', id: 11, result: {} }]);

    // Legacy ci_sess_<12hex> session ID is treated as stale and receives list_changed
    const legacyRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner-secret',
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Mcp-Session-Id': 'ci_sess_abcdef123456',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping', params: {} }),
    });
    expect(legacyRes.status).toBe(200);
    expect(parseSessionCatalogVersion(legacyRes.headers.get('mcp-session-id') ?? undefined)).toBe(MCP_TOOL_CATALOG_VERSION);
    expect(parseSseFrames(await legacyRes.text())).toEqual([
      { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
      { jsonrpc: '2.0', id: 12, result: {} },
    ]);
  });

  it('authenticates GET /mcp before SSE, emits list_changed for stale sessions, and returns 405 for non-SSE callers', async () => {
    const baseUrl = await startHub();

    // Unauthenticated GET /mcp must return 401 with WWW-Authenticate and leak no version headers
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': 'ci_sess_abcdef123456' },
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain('oauth-protected-resource');
    expect(unauthRes.headers.get('x-council-it-version')).toBeNull();
    expect(unauthRes.headers.get('x-mcp-tool-catalog-version')).toBeNull();

    // Authenticated GET /mcp without text/event-stream returns 405 Allow: POST, DELETE
    const nonSseRes = await fetch(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: { Authorization: 'Bearer owner-secret', Accept: 'application/json' },
    });
    expect(nonSseRes.status).toBe(405);
    expect(nonSseRes.headers.get('allow')).toBe('POST, DELETE');

    // Authenticated GET /mcp with SSE and stale session emits list_changed and rotates session ID
    const staleGetRes = await fetch(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer owner-secret',
        Accept: 'text/event-stream',
        'Mcp-Session-Id': 'ci_sess_abcdef123456',
      },
    });
    expect(staleGetRes.status).toBe(200);
    expect(staleGetRes.headers.get('content-type')).toContain('text/event-stream');
    expect(staleGetRes.headers.get('x-council-it-version')).toBe(HUB_VERSION);
    expect(staleGetRes.headers.get('x-mcp-tool-catalog-version')).toBe(MCP_TOOL_CATALOG_VERSION);
    const rotated = staleGetRes.headers.get('mcp-session-id');
    expect(parseSessionCatalogVersion(rotated ?? undefined)).toBe(MCP_TOOL_CATALOG_VERSION);
    expect(parseSseFrames(await staleGetRes.text())).toEqual([
      { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
    ]);

    // Authenticated GET /mcp with current session closes cleanly with SSE comment and no list_changed
    const currentGetRes = await fetch(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer owner-secret',
        Accept: 'text/event-stream',
        'Mcp-Session-Id': rotated!,
      },
    });
    expect(currentGetRes.status).toBe(200);
    expect(currentGetRes.headers.get('mcp-session-id')).toBe(rotated);
    const currentBody = await currentGetRes.text();
    expect(currentBody).toBe(': catalog-current\n\n');
    expect(parseSseFrames(currentBody)).toEqual([]);
  });

  it('sanitizes malformed MCP-Protocol-Version headers and initialize params against header injection', async () => {
    const baseUrl = await startHub();

    const validHeaderRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner-secret',
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'ping', params: {} }),
    });
    expect(validHeaderRes.status).toBe(200);
    expect(validHeaderRes.headers.get('mcp-protocol-version')).toBe('2025-06-18');

    const badHeaderRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner-secret',
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'MCP-Protocol-Version': '2025-06-18; X-Evil: 1',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'ping', params: {} }),
    });
    expect(badHeaderRes.status).toBe(200);
    expect(badHeaderRes.headers.get('mcp-protocol-version')).toBeNull();

    const crlfInitRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner-secret',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 22,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18\r\nX-Injected: pwned' },
      }),
    });
    expect(crlfInitRes.status).toBe(200);
    expect(crlfInitRes.headers.get('mcp-protocol-version')).toBe('2025-03-26');
    expect(crlfInitRes.headers.get('x-injected')).toBeNull();
    const crlfRpc = (await crlfInitRes.json()) as { result: { protocolVersion: string } };
    expect(crlfRpc.result.protocolVersion).toBe('2025-03-26');
  });
});
