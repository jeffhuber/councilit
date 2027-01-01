import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('Milestone 12.1c-1: Incremental REST /api/councils/:id/evidence API', () => {
  let hub: HubInstance | null = null;
  const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };

  afterEach(async () => {
    if (hub) { await hub.close(); hub = null; }
  });

  it('supports staged deferStart -> batch add, dedup, PII gate, list, remove while briefed, and launch', async () => {
    hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((r) => hub!.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const createRes = await fetch(`${base}/api/councils`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        workspaceId: 'personal', title: 'Betty Ln Gate', problem: 'Evaluate front gate operator designs.',
        deferStart: true, chairSeatId: 'chair-1',
        seats: [
          { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
          { seatId: 'seat-a', displayName: 'Seat A', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { council } = (await createRes.json()) as { council: { id: string; status: string } };
    expect(council.status).toBe('briefed');

    // PII in sourceRef fails closed with 422 + acknowledgmentHash
    const piiRes = await fetch(`${base}/api/councils/${council.id}/evidence`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        attachments: [{
          filename: 'spec.md', mimeType: 'text/markdown', contentBase64: Buffer.from('Clean notes').toString('base64'),
          sourceRef: { type: 'url', url: 'https://ghp_1234567890abcdefghij1234567890@github.com/org/repo' },
        }],
      }),
    });
    expect(piiRes.status).toBe(422);

    // Add 2 items, then re-upload identical item (deduplicated)
    const addRes = await fetch(`${base}/api/councils/${council.id}/evidence`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        attachments: [
          {
            filename: 'arch.md', mimeType: 'text/markdown', contentBase64: Buffer.from('Gate wiring architecture').toString('base64'),
            tier: 'required', sourceRef: { type: 'github', repo: 'jeffhuber/front-gate', commitSha: 'abcdef1', path: 'README.md' },
          },
          { filename: 'bid.txt', mimeType: 'text/plain', contentBase64: Buffer.from('Contractor quote $6,500').toString('base64'), tier: 'supporting' },
        ],
      }),
    });
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as { evidenceRevision: number; added: Array<{ id: string }>; manifest: { totalFiles: number } };
    expect(added.evidenceRevision).toBe(1);
    expect(added.manifest.totalFiles).toBe(2);

    const dupRes = await fetch(`${base}/api/councils/${council.id}/evidence`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        attachments: [{ filename: 'bid-copy.txt', mimeType: 'text/plain', contentBase64: Buffer.from('Contractor quote $6,500').toString('base64'), tier: 'supporting' }],
      }),
    });
    expect(dupRes.status).toBe(201);
    const dupJson = (await dupRes.json()) as { added: unknown[]; deduplicated: unknown[] };
    expect(dupJson.added).toHaveLength(0);
    expect(dupJson.deduplicated).toHaveLength(1);

    // GET /evidence returns manifest; DELETE removes while briefed and actually drops the file
    const listRes = await fetch(`${base}/api/councils/${council.id}/evidence`, { headers: { Authorization: 'Bearer owner-secret' } });
    expect(listRes.status).toBe(200);
    const delRes = await fetch(`${base}/api/councils/${council.id}/evidence/${added.added[1]!.id}`, {
      method: 'DELETE', headers: { Authorization: 'Bearer owner-secret' },
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { removedIds: string[]; manifest: { totalFiles: number; items: Array<{ id: string }> } };
    expect(delJson.removedIds).toEqual([added.added[1]!.id]);
    expect(delJson.manifest.totalFiles).toBe(1);
    expect(delJson.manifest.items.map((i) => i.id)).toEqual([added.added[0]!.id]);
    expect(await hub.store.getAttachmentFile(council.id, added.added[1]!.id)).toBeNull();

    // Launch transitions to round1_blind; post-launch DELETE fails closed with 400
    const launchRes = await fetch(`${base}/api/councils/${council.id}/launch`, { method: 'POST', headers: auth });
    expect(launchRes.status).toBe(200);
    expect(((await launchRes.json()) as { council: { status: string } }).council.status).toBe('round1_blind');

    const delAfter = await fetch(`${base}/api/councils/${council.id}/evidence/${added.added[0]!.id}`, {
      method: 'DELETE', headers: { Authorization: 'Bearer owner-secret' },
    });
    expect(delAfter.status).toBe(400);
  });
});
