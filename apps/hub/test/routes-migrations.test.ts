import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';
import { CURRENT_SCHEMA_VERSION, MemoryCouncilStore } from '../src/store.js';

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
    expect(await res.json()).toMatchObject({ ok: true, service: 'councilit-hub', schemaVersion: CURRENT_SCHEMA_VERSION });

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
});
