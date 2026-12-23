import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createHubApp, type HubInstance } from '../src/server.js';

const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'api03-ABCDEF1234567890abcdef1234567890'].join('-');
const FAKE_AWS_KEY = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const CLOUD_SEATS = {
  chairSeatId: 'hub-chair',
  allowPaidCloudSeats: true,
  budgetCapUsd: 10,
  seats: [
    { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', modelId: 'vendor-managed', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
    { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'vendor-managed', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
  ],
};

describe('Milestone 4d Server & MCP Secret/PII Guard', () => {
  const hubs: HubInstance[] = [];
  afterEach(async () => { while (hubs.length > 0) await hubs.pop()!.close(); });

  async function startHub(pdfExtractImpl?: (buf: Buffer) => Promise<string>) {
    const hub = createHubApp({ ownerAdminKey: 'test-owner', pdfExtractImpl });
    hubs.push(hub);
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', resolve));
    const port = (hub.server.address() as AddressInfo).port;
    return { baseUrl: `http://127.0.0.1:${port}`, headers: { Authorization: 'Bearer test-owner', 'Content-Type': 'application/json' } };
  }

  it('blocks REST council creation with 422 on problem, evaluationCriteria, filename, or PDF text and never echoes raw secret', async () => {
    const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF', 'utf8');
    const { baseUrl, headers } = await startHub(async () => `Internal PDF with ${FAKE_AWS_KEY}`);

    const r1 = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST', headers,
      body: JSON.stringify({ ...CLOUD_SEATS, title: 'API audit', problem: `Rotate ${FAKE_ANTHROPIC_KEY} before launch?`, evaluationCriteria: [`Check ${FAKE_AWS_KEY}`] }),
    });
    expect(r1.status).toBe(422);
    const t1 = await r1.text();
    expect(t1).not.toContain(FAKE_ANTHROPIC_KEY);
    expect(t1).not.toContain(FAKE_AWS_KEY);
    const j1 = JSON.parse(t1) as { matches: Array<{ field: string; kind: string; preview: string }> };
    expect(j1.matches).toHaveLength(2);
    expect(j1.matches[0]).toMatchObject({ field: 'Problem', kind: 'api_token', preview: 'sk-ant-***...' });
    expect(j1.matches[1]).toMatchObject({ field: 'Evaluation Criteria', kind: 'aws_key', preview: 'AKIA***...' });

    const pdfPayload = {
      ...CLOUD_SEATS, title: 'Vendor brief', problem: 'Review the attached PDF brief and list risks.',
      attachments: [{ filename: `brief-${FAKE_AWS_KEY}.pdf`, mimeType: 'application/pdf', contentBase64: fakePdf.toString('base64') }],
    };
    const r2 = await fetch(`${baseUrl}/api/councils`, { method: 'POST', headers, body: JSON.stringify(pdfPayload) });
    expect(r2.status).toBe(422);
    const t2 = await r2.text();
    expect(t2).not.toContain(FAKE_AWS_KEY);
    const j2 = JSON.parse(t2) as { matches: Array<{ field: string; kind: string; preview: string }>; acknowledgmentHash: string };
    expect(j2.matches).toEqual([
      { field: 'Attachment Filename', kind: 'aws_key', label: 'AWS Access Key', preview: 'AKIA***...' },
      { field: 'Attachment #1', kind: 'aws_key', label: 'AWS Access Key', preview: 'AKIA***...' },
    ]);
    expect(j2.acknowledgmentHash).toMatch(/^sha256:/);

    // Unscoped boolean cannot authorize attachments; exact acknowledgmentHash is required
    const r3Reject = await fetch(`${baseUrl}/api/councils`, { method: 'POST', headers, body: JSON.stringify({ ...pdfPayload, acknowledgeSensitiveData: true }) });
    expect(r3Reject.status).toBe(422);
    const r3 = await fetch(`${baseUrl}/api/councils`, { method: 'POST', headers, body: JSON.stringify({ ...pdfPayload, acknowledgmentHash: j2.acknowledgmentHash }) });
    expect(r3.status).toBe(201);

    const longText = `${'a'.repeat(28_000)}\nsecret=${FAKE_ANTHROPIC_KEY}`;
    const r4 = await fetch(`${baseUrl}/api/councils`, {
      method: 'POST', headers,
      body: JSON.stringify({
        ...CLOUD_SEATS, title: 'Long log', problem: 'Analyze the attached long log file.',
        attachments: [{ filename: 'long.txt', mimeType: 'text/plain', contentBase64: Buffer.from(longText, 'utf8').toString('base64') }],
      }),
    });
    expect(r4.status).toBe(422);
    expect(await r4.text()).not.toContain(FAKE_ANTHROPIC_KEY);

    const truncHub = await startHub(async () => `${'x'.repeat(24_000)}\n\n[truncated at 24000 chars]`);
    const r5 = await fetch(`${truncHub.baseUrl}/api/councils`, {
      method: 'POST', headers: truncHub.headers,
      body: JSON.stringify({
        ...CLOUD_SEATS, title: 'Truncated PDF', problem: 'Summarize the attached long PDF document.',
        attachments: [{ filename: 'big.pdf', mimeType: 'application/pdf', contentBase64: fakePdf.toString('base64') }],
      }),
    });
    expect(r5.status).toBe(422);
    expect((await r5.json()).matches[0]).toMatchObject({ field: 'Attachment #1', kind: 'unscanned_truncated_pdf' });
  });

  it('enforces PII guard on REST steer and MCP council_start / council_steer fail-closed', async () => {
    const { baseUrl, headers } = await startHub();
    const mcp = async (name: string, args: Record<string, unknown>) =>
      (await fetch(`${baseUrl}/mcp`, {
        method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })).json() as Promise<{ error?: { message: string; data?: { code?: string } }; result?: { content?: Array<{ text: string }> } }>;

    const mcpStartBlocked = await mcp('council_start', { title: 'MCP test', problem: `Review secret ${FAKE_ANTHROPIC_KEY} usage` });
    expect(mcpStartBlocked.error?.data?.code).toBe('SENSITIVE_DATA_DETECTED');
    expect(mcpStartBlocked.error?.message).not.toContain(FAKE_ANTHROPIC_KEY);

    const mcpStartOk = await mcp('council_start', { title: 'MCP clean', problem: 'Compare two reliable hosting regions.' });
    const started = JSON.parse(mcpStartOk.result?.content?.[0]?.text ?? '{}') as { councilId: string };
    expect(started.councilId).toBeTruthy();

    const mcpSteerBlocked = await mcp('council_steer', { council_id: started.councilId, message: `Use ${FAKE_AWS_KEY}` });
    expect(mcpSteerBlocked.error?.data?.code).toBe('SENSITIVE_DATA_DETECTED');
    expect(mcpSteerBlocked.error?.message).not.toContain(FAKE_AWS_KEY);

    const mcpSteerOk = await mcp('council_steer', { council_id: started.councilId, message: `Use ${FAKE_AWS_KEY}`, acknowledge_sensitive_data: true });
    expect(mcpSteerOk.error).toBeUndefined();

    const restSteerBlocked = await fetch(`${baseUrl}/api/councils/${started.councilId}/steer`, {
      method: 'POST', headers, body: JSON.stringify({ message: `Rotate ${FAKE_ANTHROPIC_KEY}` }),
    });
    expect(restSteerBlocked.status).toBe(422);
    expect(await restSteerBlocked.text()).not.toContain(FAKE_ANTHROPIC_KEY);
  });
});
