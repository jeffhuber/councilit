import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareAttachmentUpload } from '../src/attachments.js';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('Milestone 12.5b: Lifted Caps, Expanded Formats & Raw Binary Evidence Upload', () => {
  const hubs: HubInstance[] = [];
  afterEach(async () => { while (hubs.length > 0) await hubs.pop()!.close(); });
  const listen = async (hub: HubInstance) => {
    hubs.push(hub);
    await new Promise<void>((r) => hub.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  };

  it('accepts expanded structured text formats (CSV, YAML, XML, TSV, RTF)', async () => {
    const csvRes = await prepareAttachmentUpload({
      rawInput: { filename: 'bids.csv', mimeType: 'text/csv', contentBase64: Buffer.from('vendor,price\nAcme,4500\n').toString('base64') },
      councilId: 'CI-FMT', workspaceId: 'personal', dataClass: 'personal_nonsensitive', existingCount: 0, existingTotalBytes: 0,
    });
    expect(csvRes.file.extractedText).toContain('Acme,4500');

    const yamlRes = await prepareAttachmentUpload({
      rawInput: { filename: 'config.yaml', mimeType: 'text/yaml', contentBase64: Buffer.from('gate:\n  motor: hydraulic\n').toString('base64') },
      councilId: 'CI-FMT', workspaceId: 'personal', dataClass: 'personal_nonsensitive', existingCount: 0, existingTotalBytes: 0,
    });
    expect(yamlRes.file.extractedText).toContain('motor: hydraulic');
  });

  it('uploads raw binary files via POST /api/councils/:id/evidence/raw without base64 bloat', async () => {
    const hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-raw' });
    const base = await listen(hub);
    const createRes = await fetch(`${base}/api/councils`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-raw' },
      body: JSON.stringify({
        workspaceId: 'personal', title: 'Raw Upload Test', problem: 'Test raw binary evidence upload.', deferStart: true,
        chairSeatId: 'chair-1', seats: [{ seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' }],
      }),
    });
    expect(createRes.status).toBe(201);
    const { council } = (await createRes.json()) as { council: { id: string } };

    const csvBody = Buffer.from('option,cost\nHydraulic,8500\n', 'utf8');
    const rawRes = await fetch(`${base}/api/councils/${council.id}/evidence/raw`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner-raw',
        'Content-Type': 'text/csv',
        'X-Filename': encodeURIComponent('gate quotes.csv'),
        'X-Tier': 'required',
      },
      body: csvBody,
    });
    expect(rawRes.status).toBe(201);
    const body = (await rawRes.json()) as { added: Array<{ filename: string; mimeType: string; sizeBytes: number }> };
    expect(body.added).toHaveLength(1);
    expect(body.added[0]).toMatchObject({ filename: 'gate quotes.csv', mimeType: 'text/csv', sizeBytes: csvBody.length });
  });
});
