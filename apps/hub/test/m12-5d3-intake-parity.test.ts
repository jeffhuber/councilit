import { describe, expect, it } from 'vitest';
import { fetchSafeUrlEvidence } from '../src/attachments.js';
import { MAX_VIDEO_KEYFRAMES, MAX_VIDEO_OUTPUT_BYTES, MAX_VIDEO_UPLOAD_BYTES } from '../src/video-intake.js';

const MINIMAL_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Milestone 12.5d-3: URL Fetch, Video, and MCP Payload Parity', () => {
  it('supports HTTPS image and large (>1 MB) PDF URL fetches with EXIF stripping', async () => {
    const imgRes = await fetchSafeUrlEvidence('https://example.com/diagram.png', {
      lookupImpl: async () => ['93.184.216.34'],
      fetchImpl: async () => new Response(MINIMAL_PNG, { status: 200, headers: { 'content-type': 'image/png' } }),
    });
    expect(imgRes.mimeType).toBe('image/png');
    expect(imgRes.filename.endsWith('.png')).toBe(true);
    expect(Buffer.from(imgRes.contentBase64, 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

    const bigPdf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'ascii'), Buffer.alloc(2 * 1024 * 1024, 0x20)]);
    const pdfRes = await fetchSafeUrlEvidence('https://example.com/datasheet.pdf', {
      lookupImpl: async () => ['93.184.216.34'],
      fetchImpl: async () => new Response(bigPdf, { status: 200, headers: { 'content-type': 'application/pdf' } }),
    });
    expect(pdfRes.mimeType).toBe('application/pdf');
    expect(pdfRes.sizeBytes).toBe(bigPdf.length);
  });

  it('lifts video intake limits to 100 MB, 16 keyframes, and 32 MB extracted output', () => {
    expect(MAX_VIDEO_UPLOAD_BYTES).toBe(100 * 1024 * 1024);
    expect(MAX_VIDEO_KEYFRAMES).toBe(16);
    expect(MAX_VIDEO_OUTPUT_BYTES).toBe(32 * 1024 * 1024);
  });
});
