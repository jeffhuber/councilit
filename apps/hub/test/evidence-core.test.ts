import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildEvidenceManifest, createCouncil, MAX_ATTACHMENTS_PER_COUNCIL, MAX_ATTACHMENT_BYTES,
  MAX_COUNCIL_ATTACHMENTS_BYTES, MAX_NORMALIZED_ATTACHMENT_BYTES, type CouncilAttachment,
} from '@councilit/shared';
import PDFDocument from 'pdfkit';
import {
  extractPdfTextWithMeta, formatPdfPagesWithMarkers, prepareAttachmentUpload, renderScannedPdfPagesWithMeta,
} from '../src/attachments.js';

const hasPdftotext = spawnSync('pdftotext', ['-v']).status === 0;
const hasPdftoppm = spawnSync('pdftoppm', ['-v']).status === 0;

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
}

function buildMinimalPng(): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', Buffer.alloc(13)),
    pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('Milestone 12.1a: Evidence Library Core, Dedup, Page-Marked PDFs & Manifest', () => {
  it('raises limits to 50 files, 8 MB raw / 4 MB normalized images, and 32 MB total', () => {
    expect(MAX_ATTACHMENTS_PER_COUNCIL).toBe(50);
    expect(MAX_ATTACHMENT_BYTES).toBe(8 * 1024 * 1024);
    expect(MAX_NORMALIZED_ATTACHMENT_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_COUNCIL_ATTACHMENTS_BYTES).toBe(32 * 1024 * 1024);
  });

  it('deduplicates identical SHA-256 attachments only when audience, tier, and sourceRef match', async () => {
    const png = buildMinimalPng();
    const first = await prepareAttachmentUpload({
      rawInput: {
        filename: 'wiring-diagram.png', mimeType: 'image/png', contentBase64: png.toString('base64'), tier: 'required',
        sourceRef: { type: 'github', repo: 'jeffhuber/front-gate', commitSha: 'abcdef1234', path: 'docs/wiring.png' },
      },
      councilId: 'CI-GATE', workspaceId: 'personal', dataClass: 'personal_nonsensitive', existingCount: 0, existingTotalBytes: 0,
    });
    expect(first.duplicate).toBeUndefined();
    expect(first.meta.sourceRef).toEqual({ type: 'github', repo: 'jeffhuber/front-gate', commitSha: 'abcdef1234', path: 'docs/wiring.png' });

    const dup = await prepareAttachmentUpload({
      rawInput: {
        filename: 'wiring-diagram-copy.png', mimeType: 'image/png', contentBase64: png.toString('base64'), tier: 'required',
        sourceRef: { type: 'github', repo: 'jeffhuber/front-gate', commitSha: 'abcdef1234', path: 'docs/wiring.png' },
      },
      councilId: 'CI-GATE', workspaceId: 'personal', dataClass: 'personal_nonsensitive',
      existingCount: MAX_ATTACHMENTS_PER_COUNCIL, existingTotalBytes: MAX_COUNCIL_ATTACHMENTS_BYTES, existingAttachments: [first.meta],
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.meta.id).toBe(first.meta.id);

    const distinctRef = await prepareAttachmentUpload({
      rawInput: { filename: 'other.png', mimeType: 'image/png', contentBase64: png.toString('base64'), tier: 'supporting' },
      councilId: 'CI-GATE', workspaceId: 'personal', dataClass: 'personal_nonsensitive',
      existingCount: 1, existingTotalBytes: first.meta.sizeBytes, existingAttachments: [first.meta],
    });
    expect(distinctRef.duplicate).toBeUndefined();
    expect(distinctRef.meta.id).not.toBe(first.meta.id);
  });

  it('formats multi-page PDF text with [Page N] markers and flags truncated scanned PDFs', async () => {
    const formatted = formatPdfPagesWithMarkers('Intro text\fWiring specs\fPricing table\f');
    expect(formatted.pageCount).toBe(3);
    expect(formatted.text).toContain('[Page 1]\nIntro text');
    expect(formatted.text).toContain('[Page 3]\nPricing table');

    if (hasPdftotext) {
      const pdf = await new Promise<Buffer>((resolve, reject) => {
        const doc = new PDFDocument();
        const chunks: Buffer[] = [];
        doc.on('data', (c: Buffer) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        doc.text('Page one contractor bid');
        doc.addPage();
        doc.text('Page two warranty terms');
        doc.end();
      });
      const extracted = await extractPdfTextWithMeta(pdf);
      expect(extracted).toMatchObject({ pageCount: 2, truncated: false });
      expect(extracted.text).toContain('[Page 1]');
      expect(extracted.text).toContain('[Page 2]');
    }

    if (hasPdftoppm) {
      const scannedTwoPage = await new Promise<Buffer>((resolve, reject) => {
        const doc = new PDFDocument({ size: [120, 120], autoFirstPage: false });
        const chunks: Buffer[] = [];
        doc.on('data', (c: Buffer) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        doc.addPage().rect(10, 10, 80, 80).fill('#2b5876');
        doc.addPage().rect(10, 10, 80, 80).fill('#8e44ad');
        doc.end();
      });
      const trunc = await renderScannedPdfPagesWithMeta(scannedTwoPage, { maxPages: 1, dpi: 72 });
      expect(trunc.pages).toHaveLength(1);
      expect(trunc.truncated).toBe(true);
    }
  });

  it('builds deterministic EvidenceManifest matching protocol.ts placeholders and restrictedSeats', () => {
    const council = createCouncil({
      workspaceId: 'personal', title: 'Front Gate Design', problem: 'Select the best rain-resistant front gate operator.',
      dataClass: 'personal_nonsensitive', chairSeatId: 'chair-1',
      seats: [
        { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
        { seatId: 'seat-a', displayName: 'Seat A', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
        { seatId: 'seat-b', displayName: 'Seat B', vendor: 'google', wakeMode: 'manual', role: 'proposer' },
      ],
    });
    const atts: CouncilAttachment[] = [
      {
        id: 'att_site1', councilId: council.id, filename: 'site-1.jpg', mimeType: 'image/jpeg', sizeBytes: 180_000,
        sha256: 'a'.repeat(64), dataClass: 'personal_nonsensitive', restrictedSeats: null, tier: 'required',
        evidenceStatus: 'ready', normalized: true, pageImagePaths: [], exifStripped: true, createdAt: '2026-12-31T00:00:00.000Z',
      },
      {
        id: 'att_spec1', councilId: council.id, filename: 'operator-spec.pdf', mimeType: 'application/pdf', sizeBytes: 420_000,
        sha256: 'b'.repeat(64), dataClass: 'personal_nonsensitive', restrictedSeats: ['chair-1', 'seat-a'], tier: 'supporting',
        evidenceStatus: 'truncated', pageCount: 18, extractedChars: 60_000, sourceRef: { type: 'url', url: 'https://example.com/spec.pdf' },
        pageImagePaths: [], exifStripped: false, createdAt: '2026-12-31T00:00:01.000Z',
      },
    ];
    council.attachments = atts;
    council.evidenceRevision = 2;

    const full = buildEvidenceManifest(council);
    expect(full).toMatchObject({
      councilId: council.id, evidenceRevision: 2, totalFiles: 2, requiredFiles: 1,
      supportingFiles: 1, imageFiles: 1, documentFiles: 1, truncatedFiles: ['att_spec1'], failedFiles: [],
    });
    expect(full.items[0]!.placeholder).toBe('attachment:att_site1');
    expect(buildEvidenceManifest(council, 'seat-b').items.map((i) => i.id)).toEqual(['att_site1']);
  });
});
