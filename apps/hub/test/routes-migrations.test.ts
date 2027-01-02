import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { HUB_VERSION } from '../src/mcp.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { CURRENT_SCHEMA_VERSION, MemoryCouncilStore } from '../src/store.js';
import { isCodexSubscriptionAuthJson, resolveRunnerRuntimeConfig } from '../../runner/src/pair.js';

describe('Schema Migrations & Extracted Routes Health', () => {
  let hub: HubInstance | null = null;

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  it('exposes current schemaVersion on /health and falls back cleanly on store error', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-council-it-version')).toBe(HUB_VERSION);
    const health = (await res.json()) as Record<string, unknown>;
    expect(health).toMatchObject({ ok: true, service: 'councilit-hub', hubVersion: HUB_VERSION, schemaVersion: CURRENT_SCHEMA_VERSION });
    expect(health).not.toHaveProperty('runnerOnline');

    store.getSchemaVersion = async () => { throw new Error('db down'); };
    const fallbackRes = await fetch(`${baseUrl}/health`);
    expect(fallbackRes.status).toBe(200);
    expect(await fallbackRes.json()).toMatchObject({ ok: true, schemaVersion: 'unknown' });
  });

  it('serves public /privacy and /terms HTML pages without authentication', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    for (const [path, heading] of [['/privacy', 'Privacy Policy'], ['/terms', 'Terms of Service']] as const) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      const html = await res.text();
      expect(html).toContain(heading);
      expect(html).toContain('Council It');
      expect(html).not.toContain('<script');
    }
  });

  it('defines idempotent schema_migrations table and baseline version in schema.sql', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const sql = readFileSync(join(dir, '../db/schema.sql'), 'utf-8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS schema_migrations');
    expect(sql).toContain(`'${CURRENT_SCHEMA_VERSION}'`);
    expect(sql).toContain('ON CONFLICT (version) DO NOTHING');
  });

  it('supports authenticated /ws/runner probe and validates shared runner runtime/Codex auth helpers', async () => {
    const store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', runnerSecret: 'probe-secret-123' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const wsUrl = `ws://127.0.0.1:${(hub.server.address() as AddressInfo).port}/ws/runner`;

    const probe = (token: string) => new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}`, 'X-Runner-Workspace': 'personal', 'X-Runner-Probe': '1' } });
      ws.once('close', (code) => resolve(code));
    });
    expect(await probe('probe-secret-123')).toBe(1000);
    expect(await probe('wrong-secret')).toBe(1008);

    expect(isCodexSubscriptionAuthJson('{"auth_mode":"chatgpt","tokens":{"access_token":"tok"}}')).toBe(true);
    expect(isCodexSubscriptionAuthJson('{"tokens":{}}')).toBe(false);
    expect(isCodexSubscriptionAuthJson('{"tokens":[]}')).toBe(false);
    expect(isCodexSubscriptionAuthJson('{"auth_mode":"api_key","OPENAI_API_KEY":"sk-x","tokens":{"access_token":"t"}}')).toBe(false);

    const cfg = resolveRunnerRuntimeConfig(
      { COUNCIL_HUB_WS_URL: 'wss://other.example.com/ws/runner' },
      { hubWsUrl: 'wss://mcp.councilit.ai/ws/runner', hubHttpUrl: 'https://mcp.councilit.ai', workspaceId: 'work', runnerToken: 'tok', tokenId: 'id', label: 'Mac', pairedAt: '2026-01-01T00:00:00Z' },
    );
    expect([cfg.pairedConfig, cfg.hubHttpUrl, cfg.workspaceId]).toEqual([null, 'https://other.example.com', 'personal']);
  });
});
