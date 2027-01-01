import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';

async function callMcp(base: string, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return (await res.json()) as {
    result?: { content?: Array<{ text: string }> };
    error?: { message: string; data?: Record<string, unknown> };
  };
}

describe('Milestone 12.1c-2: MCP council_evidence Tool & Staged defer_start', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('supports defer_start -> add (with PII gate), list, paginated read, remove, and launch via MCP', async () => {
    hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((r) => hub!.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const start = await callMcp(base, 'owner-secret', 'council_start', {
      title: 'Front Gate MCP Pilot',
      problem: 'Compare rain-resistant gate operators using all site photos and docs.',
      panel: 'manual',
      defer_start: true,
    });
    const started = JSON.parse(start.result!.content![0]!.text) as { councilId: string; status: string; nextStep?: string };
    expect(started.status).toBe('briefed');
    expect(started.nextStep).toContain('council_evidence');

    const piiBlocked = await callMcp(base, 'owner-secret', 'council_evidence', {
      council_id: started.councilId,
      action: 'add',
      attachments: [{
        filename: 'notes.md', mimeType: 'text/markdown', contentBase64: Buffer.from('Clean body', 'utf8').toString('base64'),
        sourceRef: { type: 'url', url: 'https://ghp_1234567890abcdefghij1234567890@github.com/org/repo' },
      }],
    });
    expect(piiBlocked.error?.data?.code).toBe('SENSITIVE_DATA_DETECTED');

    const add = await callMcp(base, 'owner-secret', 'council_evidence', {
      council_id: started.councilId,
      action: 'add',
      attachments: [
        {
          filename: 'gate-arch.md', mimeType: 'text/markdown',
          contentBase64: Buffer.from('A'.repeat(120) + 'GATE_SPEC_BODY', 'utf8').toString('base64'),
          tier: 'required',
          sourceRef: { type: 'github', repo: 'jeffhuber/front-gate', commitSha: '1234567', path: 'README.md' },
        },
        {
          filename: 'temp-note.txt', mimeType: 'text/plain',
          contentBase64: Buffer.from('Temporary scratch note', 'utf8').toString('base64'),
          tier: 'supporting',
        },
      ],
    });
    const added = JSON.parse(add.result!.content![0]!.text) as { addedCount: number; added: Array<{ id: string }>; evidenceRevision: number };
    expect(added.addedCount).toBe(2);
    expect(added.evidenceRevision).toBe(1);

    const list = await callMcp(base, 'owner-secret', 'council_evidence', { council_id: started.councilId, action: 'list' });
    expect(JSON.parse(list.result!.content![0]!.text).manifest.totalFiles).toBe(2);

    const read = await callMcp(base, 'owner-secret', 'council_evidence', {
      council_id: started.councilId, action: 'read', attachment_id: added.added[0]!.id, offset: 120, limit: 14,
    });
    expect(JSON.parse(read.result!.content![0]!.text)).toMatchObject({
      text: 'GATE_SPEC_BODY', hasMore: false, trustLevel: 'untrusted_attachment_data',
    });

    const rem = await callMcp(base, 'owner-secret', 'council_evidence', {
      council_id: started.councilId, action: 'remove', attachment_id: added.added[1]!.id,
    });
    expect(JSON.parse(rem.result!.content![0]!.text).manifest.totalFiles).toBe(1);

    const launch = await callMcp(base, 'owner-secret', 'council_evidence', { council_id: started.councilId, action: 'launch' });
    expect(JSON.parse(launch.result!.content![0]!.text)).toMatchObject({ status: 'round1_blind', attachmentsCount: 1 });
  });
});
