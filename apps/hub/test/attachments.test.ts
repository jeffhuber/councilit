import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { getVisibleViewForSeat, MAX_ATTACHMENTS_PER_COUNCIL } from '@councilit/shared';
import PDFDocument from 'pdfkit';
import {
  extractSafeAttachmentText,
  fetchSafeUrlEvidence,
  htmlToSafePlainText,
  isPrivateOrReservedIp,
  prepareAttachmentUpload,
  stripJpegExif,
  stripPngMetadata,
  stripWebpMetadata,
} from '../src/attachments.js';
import { createHubApp, type HubInstance } from '../src/server.js';

function buildJpeg(withMeta = true): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const jfif = Buffer.from([0xff, 0xe0, 0x00, 0x08, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const exif = Buffer.from([0xff, 0xe1, 0x00, 0x0a, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x47, 0x50]);
  const sos1 = Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x00, 0x11, 0xff, 0x00, 0x22]);
  const eoi = Buffer.from([0xff, 0xd9]);
  const trailing = Buffer.from('ExifTrailingMPF');
  return withMeta ? Buffer.concat([soi, jfif, exif, sos1, exif, eoi, trailing]) : Buffer.concat([soi, jfif, sos1, eoi]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
}

function buildPng(withExif = true): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = pngChunk('IHDR', Buffer.alloc(13));
  const idat = pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]));
  const exif = pngChunk('eXIf', Buffer.from('GPS_SECRET'));
  const iend = pngChunk('IEND', Buffer.alloc(0));
  return withExif ? Buffer.concat([sig, ihdr, exif, idat, iend]) : Buffer.concat([sig, ihdr, idat, iend]);
}

function buildWebpWithExif(): Buffer {
  const vp8x = Buffer.concat([Buffer.from('VP8X'), Buffer.from([10, 0, 0, 0]), Buffer.from([0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0])]);
  const exif = Buffer.concat([Buffer.from('EXIF'), Buffer.from([4, 0, 0, 0]), Buffer.from('GPS!')]);
  const hdr = Buffer.alloc(12);
  hdr.write('RIFF', 0, 'ascii');
  hdr.writeUInt32LE(4 + vp8x.length + exif.length, 4);
  hdr.write('WEBP', 8, 'ascii');
  return Buffer.concat([hdr, vp8x, exif]);
}

describe('Multimodal Attachments Storage, Metadata Stripping & REST API', () => {
  let hub: HubInstance | null = null;
  const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  it('strips metadata across JPEG (multi-scan + trailing), PNG (eXIf), and WebP (EXIF/VP8X)', () => {
    const j = stripJpegExif(buildJpeg(true));
    expect(j.stripped).toBe(true);
    expect(j.buffer.includes(Buffer.from('Exif'))).toBe(false);
    expect(j.buffer.equals(buildJpeg(false))).toBe(true);
    expect(() => stripJpegExif(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toThrow(/missing scan/);

    const p = stripPngMetadata(buildPng(true));
    expect(p.stripped).toBe(true);
    expect(p.buffer.includes(Buffer.from('GPS_SECRET'))).toBe(false);
    expect(p.buffer.equals(buildPng(false))).toBe(true);

    const w = stripWebpMetadata(buildWebpWithExif());
    expect(w.stripped).toBe(true);
    expect(w.buffer.includes(Buffer.from('GPS!'))).toBe(false);
    expect((w.buffer[20] & 0x0c)).toBe(0);
  });

  it('validates magic bytes, restrictedSeats allowlist, and compacts inline base64 data URIs', async () => {
    await expect(
      prepareAttachmentUpload({
        rawInput: { filename: 'x.png', mimeType: 'image/png', contentBase64: buildPng(false).toString('base64'), restrictedSeats: ['ghost'] },
        councilId: 'CI-1', workspaceId: 'personal', dataClass: 'personal_nonsensitive', allowedSeatIds: ['seat-a'], existingCount: 0, existingTotalBytes: 0,
      }),
    ).rejects.toThrow(/unknown seatId/);

    const ok = await prepareAttachmentUpload({
      rawInput: { filename: 'x.png', mimeType: 'image/png', contentBase64: buildPng(false).toString('base64'), restrictedSeats: ['seat-a'] },
      councilId: 'CI-1', workspaceId: 'personal', dataClass: 'personal_nonsensitive', allowedSeatIds: ['seat-a'], existingCount: 0, existingTotalBytes: 0,
    });
    expect(ok.meta.restrictedSeats).toEqual(['seat-a']);

    const bigB64 = 'A'.repeat(120);
    const extracted = extractSafeAttachmentText('text/html', Buffer.from(`<img src="data:image/jpeg;base64,${bigB64}"/>Cube Snap`, 'utf8'));
    expect(extracted).toContain('[inline base64 asset omitted]');
    expect(extracted).not.toContain(bigB64);
  });

  it('handles atomic inline uploads, safe serving headers, Unicode downloads, isolation, and count caps', async () => {
    hub = createHubApp({
      publicBaseUrl: 'http://127.0.0.1:0',
      ownerAdminKey: 'owner-secret',
      googleAuth: { sessionSecret: 'test-session-secret', userWorkspaces: { 'angel@example.com': { workspaces: ['angel', 'family'], finalizeWorkspaces: ['angel'] } } },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    const createRes = await fetch(`${base}/api/councils`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal',
        title: 'Cube Snap Capture Redesign',
        problem: 'Improve the two-photo capture guidance and flip animation.',
        chairSeatId: 'chair-1',
        seats: [
          { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
          { seatId: 'seat-a', displayName: 'Seat A', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
        ],
        attachments: [
          { filename: '../Screenshot 1.23\u202fAM.jpg', mimeType: 'image/jpeg', contentBase64: buildJpeg(true).toString('base64') },
          { filename: 'devin-mock.html', mimeType: 'text/html', contentBase64: Buffer.from('<script>alert(1)</script>Mockup').toString('base64') },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { council } = (await createRes.json()) as { council: { id: string; briefRevision: number; attachments: Array<{ id: string; filename: string; exifStripped: boolean }> } };
    expect(council.attachments[0].exifStripped).toBe(true);
    const live = (await hub.store.getCouncil(council.id))!;
    const seatView = getVisibleViewForSeat(structuredClone(live), 'seat-a', 0);
    expect('attachments' in seatView.pinnedBrief).toBe(false);
    expect(seatView.untrustedAttachments?.every((a) => a.trustLevel === 'untrusted_attachment_data')).toBe(true);

    const imgRes = await fetch(`${base}/api/councils/${council.id}/attachments/${council.attachments[0].id}`, { headers: { Authorization: 'Bearer owner-secret' } });
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('cache-control')).toBe('private, no-store');
    expect(imgRes.headers.get('content-disposition')).toContain("filename*=UTF-8''");

    const htmlRes = await fetch(`${base}/api/councils/${council.id}/attachments/${council.attachments[1].id}`, { headers: { Authorization: 'Bearer owner-secret' } });
    expect(htmlRes.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(htmlRes.headers.get('content-security-policy')).toBe('sandbox');

    await hub.store.saveUserSession({ id: 'sess-angel', email: 'angel@example.com', name: 'Angel', picture: null, allowedWorkspaces: ['angel'], isAdmin: false, expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: new Date().toISOString() });
    const angelSig = createHmac('sha256', 'test-session-secret').update('sess-angel').digest('base64url');
    const forbidden = await fetch(`${base}/api/councils/${council.id}/attachments/${council.attachments[0].id}`, { headers: { Cookie: `ci_session=sess-angel.${angelSig}` } });
    expect(forbidden.status).toBe(403);

    // Exceeding MAX_ATTACHMENTS_PER_COUNCIL inline must fail closed with 400
    const overLimit = await fetch(`${base}/api/councils`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal', title: 'Too Many', problem: 'Should reject > max attachments.', chairSeatId: 'chair-1',
        seats: [{ seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' }],
        attachments: Array.from({ length: MAX_ATTACHMENTS_PER_COUNCIL + 1 }, (_, i) => ({
          filename: `img-${i}.png`, mimeType: 'image/png', contentBase64: buildPng(false).toString('base64'),
        })),
      }),
    });
    expect(overLimit.status).toBe(400);
  });

  it('validates PDF magic bytes, extracts PDF text, and enforces SSRF-safe HTTPS URL fetching', async () => {
    await expect(
      prepareAttachmentUpload({
        rawInput: { filename: 'fake.pdf', mimeType: 'application/pdf', contentBase64: Buffer.from('NOT_A_PDF').toString('base64') },
        councilId: 'CI-PDF', workspaceId: 'personal', dataClass: 'personal_nonsensitive', existingCount: 0, existingTotalBytes: 0,
      }),
    ).rejects.toThrow(/%PDF-/);

    const samplePdf = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument();
      const bufs: Buffer[] = [];
      doc.on('data', (c: Buffer) => bufs.push(c));
      doc.on('end', () => resolve(Buffer.concat(bufs)));
      doc.on('error', reject);
      doc.text('Quote Summary: Total cash price is $11,350 including mandatory dealer fees.');
      doc.end();
    });
    const hasPdftotext = spawnSync('pdftotext', ['-v']).status === 0;
    const pdfExtractImpl = hasPdftotext ? undefined : async () => 'Quote Summary: Total cash price is $11,350 including mandatory dealer fees.';
    const preparedPdf = await prepareAttachmentUpload({
      rawInput: { filename: 'quote.pdf', mimeType: 'application/pdf', contentBase64: samplePdf.toString('base64') },
      councilId: 'CI-PDF', workspaceId: 'personal', dataClass: 'personal_nonsensitive', existingCount: 0, existingTotalBytes: 0,
      pdfExtractImpl,
    });
    expect(preparedPdf.meta.mimeType).toBe('application/pdf');
    expect(preparedPdf.file.extractedText).toContain('11,350');

    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('10.2.3.4')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:192.168.1.5')).toBe(true);
    expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);
    expect(htmlToSafePlainText('<script>evil()</script><h1>Price</h1><p>$9,600 &amp; fees < $10k')).toBe('Price $9,600 & fees < $10k');
    expect(htmlToSafePlainText(`${' '.repeat(50_000)}ok`)).toBe('ok');

    await expect(fetchSafeUrlEvidence('http://example.com')).rejects.toThrow(/https:\/\//i);
    await expect(fetchSafeUrlEvidence('https://169.254.169.254/latest/meta-data')).rejects.toThrow(/blocked/i);
    await expect(
      fetchSafeUrlEvidence('https://internal.example.com', { lookupImpl: async () => ['10.0.0.5'] }),
    ).rejects.toThrow(/public IP/i);
    await expect(
      fetchSafeUrlEvidence('https://redir.example.com', {
        lookupImpl: async (h) => (h === 'redir.example.com' ? ['93.184.216.34'] : ['192.168.1.1']),
        fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://192.168.1.1/secret' } }),
      }),
    ).rejects.toThrow(/blocked/i);

    hub = createHubApp({
      publicBaseUrl: 'http://127.0.0.1:0',
      ownerAdminKey: 'owner-secret',
      pdfExtractImpl,
      urlLookupImpl: async () => ['93.184.216.34'],
      urlFetchImpl: async () =>
        new Response('<html><body><script>x=1</script><h1>YAM Spec</h1><p>Reach 750 mm</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const urlRes = await fetch(`${base}/api/attachments/fetch-url`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ url: 'https://i2rt.com/products/yam' }),
    });
    expect(urlRes.status).toBe(200);
    const ev = (await urlRes.json()) as { filename: string; mimeType: string; contentBase64: string };
    expect(ev.mimeType).toBe('text/plain');
    const decoded = Buffer.from(ev.contentBase64, 'base64').toString('utf8');
    expect(decoded).toContain('Source URL: https://i2rt.com/products/yam');
    expect(decoded).toContain('Reach 750 mm');
    expect(decoded).not.toContain('x=1');

    const pdfCouncilRes = await fetch(`${base}/api/councils`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: 'personal', title: 'PDF Format Test', problem: 'Check quote', criteria: ['Price'],
        chairSeatId: 'chair-1',
        seats: [
          { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
          { seatId: 'seat-a', displayName: 'Seat A', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
        ],
        attachments: [{ filename: 'quote.pdf', mimeType: 'application/pdf', contentBase64: samplePdf.toString('base64') }],
      }),
    });
    expect(pdfCouncilRes.status).toBe(201);
    const { council: pdfCouncil } = (await pdfCouncilRes.json()) as { council: { id: string; attachments: Array<{ id: string }> } };
    const textRes = await fetch(`${base}/api/councils/${pdfCouncil.id}/attachments/${pdfCouncil.attachments[0].id}?format=text`, {
      headers: { Authorization: 'Bearer owner-secret' },
    });
    expect(textRes.status).toBe(200);
    expect(await textRes.text()).toContain('11,350');
  });
});
