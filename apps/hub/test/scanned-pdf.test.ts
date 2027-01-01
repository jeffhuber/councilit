import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_ATTACHMENTS_PER_COUNCIL, MAX_ATTACHMENT_BYTES, MAX_COUNCIL_ATTACHMENTS_BYTES, ProtocolError } from '@councilit/shared';
import PDFDocument from 'pdfkit';
import { extractPdfText, prepareAttachmentUpload, renderScannedPdfPages, stripJpegExif } from '../src/attachments.js';
import { createHubApp, type HubInstance } from '../src/server.js';

const WEBHOOK_SECRET = `whsec_${Buffer.from('scanned-pdf-email-webhook-key-32').toString('base64')}`;
const AUTH_OK = { spf: 'pass', dkim: 'pass', dmarc: 'pass' };
const hasPoppler = spawnSync('pdftoppm', ['-v']).status === 0 && spawnSync('pdftotext', ['-v']).status === 0;

function buildJpeg(withExif = true, padBytes = 0): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const jfif = Buffer.from([0xff, 0xe0, 0x00, 0x08, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const exif = Buffer.from([0xff, 0xe1, 0x00, 0x0a, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x47, 0x50]);
  const payload = padBytes > 0 ? Buffer.alloc(padBytes, 0x11) : Buffer.from([0x11, 0xff, 0x00, 0x22]);
  const sos = Buffer.concat([Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x00]), payload]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return withExif ? Buffer.concat([soi, jfif, exif, sos, eoi, Buffer.from('ExifTail')]) : Buffer.concat([soi, jfif, sos, eoi]);
}

function buildImageOnlyPdf(pageCount = 2, pageSize: [number, number] = [200, 200]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: pageSize, autoFirstPage: false });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    for (let i = 0; i < pageCount; i += 1) {
      doc.addPage({ size: pageSize });
      doc.rect(20, 20, 160, 160).fill(i % 2 === 0 ? '#2b5876' : '#8e44ad');
    }
    doc.end();
  });
}

function signWebhook(body: string, id = 'msg_scan_1') {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', Buffer.from(WEBHOOK_SECRET.slice(6), 'base64')).update(`${id}.${ts}.${body}`, 'utf8').digest('base64');
  return { 'Content-Type': 'application/json', 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` };
}

describe('Milestone 7: Scanned-PDF pdftoppm Vision Fallback', () => {
  const hubs: HubInstance[] = [];
  afterEach(async () => { while (hubs.length > 0) await hubs.pop()!.close(); });
  const listen = async (hub: HubInstance) => {
    hubs.push(hub);
    await new Promise<void>((r) => hub.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  };

  it('distinguishes empty-text PDFs from corrupt PDFs and renders real page JPEGs via pdftoppm with temp cleanup', async () => {
    await expect(renderScannedPdfPages(Buffer.from('NOT_A_PDF'))).rejects.toThrow(/%PDF-/);
    await expect(renderScannedPdfPages(Buffer.from('%PDF-1.4\n'), { maxPages: 0 })).rejects.toThrow(/maxPages/);
    await expect(renderScannedPdfPages(Buffer.from('%PDF-1.4\n'), { dpi: 999 })).rejects.toThrow(/dpi/);
    if (!hasPoppler) return;

    const scannedPdf = await buildImageOnlyPdf(2);
    await expect(extractPdfText(scannedPdf)).rejects.toMatchObject({ code: 'PDF_NO_TEXT' });
    await expect(extractPdfText(Buffer.from('%PDF-1.4\nCORRUPT'))).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' });
    await expect(renderScannedPdfPages(Buffer.from('%PDF-1.4\nCORRUPT'))).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' });

    const beforeDirs = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('councilit-pdf-')));
    const pages = await renderScannedPdfPages(scannedPdf);
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith('councilit-pdf-') && !beforeDirs.has(n))).toEqual([]);
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      expect([page[0], page[1]]).toEqual([0xff, 0xd8]);
      expect(stripJpegExif(page).stripped).toBe(false);
    }
    expect(await renderScannedPdfPages(scannedPdf, { maxPages: 1, dpi: 72 })).toHaveLength(1);
    const oversizedPagePdf = await buildImageOnlyPdf(1, [14_400, 14_400]);
    const bounded = await renderScannedPdfPages(oversizedPagePdf);
    expect(bounded).toHaveLength(1);
    expect(bounded[0].length).toBeLessThan(MAX_ATTACHMENT_BYTES);
  });

  it('falls back to EXIF-stripped page JPEGs in prepareAttachmentUpload and enforces count, byte, and error guards', async () => {
    const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF', 'utf8');
    const b64 = fakePdf.toString('base64');
    const base = { councilId: 'CI-SCAN', workspaceId: 'personal' as const, dataClass: 'personal_nonsensitive' as const, existingCount: 0, existingTotalBytes: 0 };

    const prepared = await prepareAttachmentUpload({
      ...base, workspaceId: 'angel', dataClass: 'confidential', allowedSeatIds: ['chair-1', 'seat-a'],
      rawInput: { filename: 'Contract Scan.PDF', mimeType: 'application/pdf', contentBase64: b64, restrictedSeats: ['seat-a'] },
      pdfExtractImpl: async () => { throw new ProtocolError('PDF_NO_TEXT', 'empty'); },
      pdfRenderPagesImpl: async () => [buildJpeg(true), buildJpeg(true)],
    });
    expect(prepared.derivedAttachments).toHaveLength(2);
    expect(prepared.meta.pageImagePaths).toEqual(prepared.derivedAttachments!.map((d) => d.meta.id));
    expect(prepared.file.extractedText).toBe('[Scanned PDF: rendered 2 page image(s) for vision analysis]');
    expect(prepared.derivedAttachments!.map((d) => d.meta.filename)).toEqual(['Contract Scan-page-1.jpg', 'Contract Scan-page-2.jpg']);
    for (const d of prepared.derivedAttachments!) {
      expect(d.meta).toMatchObject({ mimeType: 'image/jpeg', exifStripped: true, dataClass: 'confidential', restrictedSeats: ['seat-a'] });
      expect(d.file.workspaceId).toBe('angel');
      expect(d.file.dataBytes.includes(Buffer.from('Exif'))).toBe(false);
    }

    // Corrupt or busy PDF errors must NOT trigger vision fallback
    let renderCalled = false;
    await expect(prepareAttachmentUpload({
      ...base, rawInput: { filename: 'corrupt.pdf', mimeType: 'application/pdf', contentBase64: b64 },
      pdfExtractImpl: async () => { throw new ProtocolError('INVALID_ATTACHMENT', 'corrupt'); },
      pdfRenderPagesImpl: async () => { renderCalled = true; return [buildJpeg(false)]; },
    })).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' });
    expect(renderCalled).toBe(false);

    // Zero rendered pages, count cap, per-page byte cap, and total council byte cap fail closed
    await expect(prepareAttachmentUpload({
      ...base, rawInput: { filename: 'empty.pdf', mimeType: 'application/pdf', contentBase64: b64 },
      pdfExtractImpl: async () => '   ', pdfRenderPagesImpl: async () => [],
    })).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' });

    await expect(prepareAttachmentUpload({
      ...base, existingCount: MAX_ATTACHMENTS_PER_COUNCIL - 2,
      rawInput: { filename: 'scan.pdf', mimeType: 'application/pdf', contentBase64: b64 },
      pdfExtractImpl: async () => '', pdfRenderPagesImpl: async () => [buildJpeg(false), buildJpeg(false)],
    })).rejects.toMatchObject({ code: 'TOO_MANY_ATTACHMENTS' });

    await expect(prepareAttachmentUpload({
      ...base, rawInput: { filename: 'huge-page.pdf', mimeType: 'application/pdf', contentBase64: b64 },
      pdfExtractImpl: async () => '', pdfRenderPagesImpl: async () => [buildJpeg(false, MAX_ATTACHMENT_BYTES + 1)],
    })).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });

    await expect(prepareAttachmentUpload({
      ...base, existingTotalBytes: MAX_COUNCIL_ATTACHMENTS_BYTES - fakePdf.length - 10,
      rawInput: { filename: 'over-total.pdf', mimeType: 'application/pdf', contentBase64: b64 },
      pdfExtractImpl: async () => '', pdfRenderPagesImpl: async () => [buildJpeg(false)],
    })).rejects.toMatchObject({ code: 'ATTACHMENT_TOTAL_TOO_LARGE' });
  });

  it('persists derived scanned-PDF page JPEGs on POST /api/councils and serves them with ACL enforcement', async () => {
    const scannedPdf = await buildImageOnlyPdf(2);
    const hub = createHubApp({
      publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret',
      ...(hasPoppler ? {} : { pdfExtractImpl: async () => '', pdfRenderPagesImpl: async () => [buildJpeg(true), buildJpeg(true)] }),
    });
    const base = await listen(hub);
    const createRes = await fetch(`${base}/api/councils`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' },
      body: JSON.stringify({
        workspaceId: 'personal', title: 'Scanned Invoice Review', problem: 'Review the attached scanned PDF invoice.', chairSeatId: 'chair-1',
        seats: [
          { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
          { seatId: 'seat-a', displayName: 'Seat A', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
          { seatId: 'seat-b', displayName: 'Seat B', vendor: 'google', wakeMode: 'manual', role: 'proposer' },
        ],
        attachments: [{ filename: 'invoice.pdf', mimeType: 'application/pdf', contentBase64: scannedPdf.toString('base64'), restrictedSeats: ['chair-1', 'seat-a'] }],
      }),
    });
    expect(createRes.status).toBe(201);
    const { council } = (await createRes.json()) as { council: { id: string; attachments: Array<{ id: string; filename: string; mimeType: string; pageImagePaths: string[]; exifStripped: boolean }> } };
    expect(council.attachments).toHaveLength(3);
    const [pdfAtt, p1, p2] = council.attachments;
    expect(pdfAtt).toMatchObject({ mimeType: 'application/pdf', pageImagePaths: [p1.id, p2.id] });
    expect(p1).toMatchObject({ filename: 'invoice-page-1.jpg', mimeType: 'image/jpeg', exifStripped: true });
    expect(p2).toMatchObject({ filename: 'invoice-page-2.jpg', mimeType: 'image/jpeg', exifStripped: true });

    const textRes = await fetch(`${base}/api/councils/${council.id}/attachments/${pdfAtt.id}?format=text`, { headers: { Authorization: 'Bearer owner-secret' } });
    expect(textRes.status).toBe(200);
    expect(await textRes.text()).toBe('[Scanned PDF: rendered 2 page image(s) for vision analysis]');

    const pageRes = await fetch(`${base}/api/councils/${council.id}/attachments/${p1.id}`, { headers: { Authorization: 'Bearer owner-secret' } });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get('content-type')).toContain('image/jpeg');
    expect(pageRes.headers.get('content-disposition')).toMatch(/^inline;/);
    const pageBuf = Buffer.from(await pageRes.arrayBuffer());
    expect([pageBuf[0], pageBuf[1]]).toEqual([0xff, 0xd8]);

    const seatBToken = await hub.auth.issueSeatToken({
      workspaceId: 'personal', councilId: council.id, seatId: 'seat-b', vendor: 'google', modelId: 'gemini',
      assignmentId: 'asgn-b', expiresAt: new Date(Date.now() + 60_000).toISOString(), scopes: ['council:read'],
    });
    expect((await fetch(`${base}/api/councils/${council.id}/attachments/${p1.id}`, { headers: { Authorization: `Bearer ${seatBToken.rawToken}` } })).status).toBe(403);
  });

  it('fails closed on scanned PDFs in email intake (HTTP 202 blocked: sensitive_data_detected)', async () => {
    const scannedPdf = await buildImageOnlyPdf(1);
    const sent: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) =>
      String(input) === 'https://api.resend.com/emails'
        ? (sent.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>), new Response('{"id":"re_1"}', { status: 200 }))
        : new Response('not found', { status: 404 });
    const hub = createHubApp({
      ownerAdminKey: 'owner-k', publicBaseUrl: 'https://councilit.ai',
      googleAuth: { userWorkspaces: { 'jeff@example.com': { workspaces: ['personal'], isAdmin: true } } },
      ...(hasPoppler ? {} : { pdfExtractImpl: async () => '', pdfRenderPagesImpl: async () => [buildJpeg(false)] }),
      emailIntake: { webhookSecret: WEBHOOK_SECRET, resendApiKey: 're_test', fetchImpl: mockFetch },
    });
    const base = await listen(hub);
    const body = JSON.stringify({
      type: 'email.received',
      data: {
        email_id: 'em_scan_1', from: 'jeff@example.com', to: ['ask@councilit.com'], subject: 'Scanned Tax Doc',
        text: 'Please review attached document.', authentication: AUTH_OK,
        attachments: [{ filename: 'tax-scan.pdf', content_type: 'application/pdf', contentBase64: scannedPdf.toString('base64') }],
      },
    });
    const res = await fetch(`${base}/api/webhooks/email/inbound`, { method: 'POST', headers: signWebhook(body), body });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, blocked: 'sensitive_data_detected' });
    expect(await hub.store.listCouncils()).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(String(sent[0].text)).toContain('Scanned PDF Page Image (Unscanned Visual Content)');
  });
});
