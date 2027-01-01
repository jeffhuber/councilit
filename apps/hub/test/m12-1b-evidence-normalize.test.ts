import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildEvidenceManifest, createCouncil, launchBriefedCouncil, MAX_NORMALIZED_ATTACHMENT_BYTES,
  steerCouncil, submitContribution, type CouncilAttachment,
} from '@councilit/shared';
import { prepareAttachmentUpload, stripJpegExif } from '../src/attachments.js';
import { normalizeVisionImage } from '../src/image-normalize.js';
import { MemoryCouncilStore } from '../src/store.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

function buildLargeNoisePng(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'councilit-m12b-norm-'));
  try {
    const outPath = join(dir, 'big.png');
    const res = spawnSync(
      'ffmpeg',
      ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=2000x1500:duration=1:rate=1,noise=alls=40:allf=t', '-frames:v', '1', outPath],
      { stdio: 'ignore' },
    );
    if (res.status !== 0) throw new Error('ffmpeg testsrc2 failed');
    return readFileSync(outPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Milestone 12.1b: EvidenceManifest, ffmpeg Image Normalization, deferStart & Store FileOps', () => {
  it('auto-normalizes oversized photos via ffmpeg, strips EXIF, and records originalSizeBytes', async () => {
    if (!hasFfmpeg) return;
    const bigPng = buildLargeNoisePng();
    expect(bigPng.length).toBeGreaterThan(512 * 1024);

    const norm = await normalizeVisionImage(bigPng, 'image/png', { thresholdBytes: 100_000, maxDimPx: 1600 });
    expect(norm.normalized).toBe(true);
    expect(norm.mimeType).toBe('image/jpeg');
    expect(norm.buffer.length).toBeLessThan(bigPng.length);
    expect(norm.buffer.length).toBeLessThanOrEqual(MAX_NORMALIZED_ATTACHMENT_BYTES);
    expect(stripJpegExif(norm.buffer).stripped).toBe(false);

    const prepared = await prepareAttachmentUpload({
      rawInput: { filename: 'site-photo.png', mimeType: 'image/png', contentBase64: bigPng.toString('base64'), tier: 'supporting' },
      councilId: 'CI-NORM', workspaceId: 'personal', dataClass: 'personal_nonsensitive', existingCount: 0, existingTotalBytes: 0,
    });
    expect(prepared.meta).toMatchObject({ normalized: true, originalSizeBytes: bigPng.length, mimeType: 'image/jpeg', exifStripped: true });
  });

  it('builds deterministic EvidenceManifest with restrictedSeats filtering and legacy truncated inference', () => {
    const council = createCouncil({
      workspaceId: 'personal', title: 'Front Gate', problem: 'Pick the best gate operator for Betty Ln.',
      deferStart: true, chairSeatId: 'chair-1',
      seats: [
        { seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
        { seatId: 'seat-a', displayName: 'Seat A', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
        { seatId: 'seat-b', displayName: 'Seat B', vendor: 'google', wakeMode: 'manual', role: 'proposer' },
      ],
    });
    expect(council.status).toBe('briefed');
    expect(council.assignments).toHaveLength(0);

    const atts: CouncilAttachment[] = [
      {
        id: 'att_1', councilId: council.id, filename: 'site.jpg', mimeType: 'image/jpeg', sizeBytes: 180_000,
        sha256: 'a'.repeat(64), dataClass: 'personal_nonsensitive', restrictedSeats: null, tier: 'required',
        extractedMarkdown: 'Legacy\n[truncated at 24000 chars]', pageImagePaths: [], exifStripped: true, createdAt: '2026-12-31T00:00:00.000Z',
      },
      {
        id: 'att_2', councilId: council.id, filename: 'bid.pdf', mimeType: 'application/pdf', sizeBytes: 220_000,
        sha256: 'b'.repeat(64), dataClass: 'personal_nonsensitive', restrictedSeats: ['chair-1', 'seat-a'], tier: 'supporting',
        evidenceStatus: 'ready', pageCount: 3, pageImagePaths: [], exifStripped: false, createdAt: '2026-12-31T00:00:01.000Z',
      },
    ];
    council.attachments = atts;
    council.evidenceRevision = 2;

    const full = buildEvidenceManifest(council);
    expect(full).toMatchObject({ totalFiles: 2, requiredFiles: 1, supportingFiles: 1, truncatedFiles: ['att_1'] });
    expect(full.items[0]!.placeholder).toBe('attachment:att_1');
    expect(buildEvidenceManifest(council, 'seat-b').items.map((i) => i.id)).toEqual(['att_1']);

    // Steering while briefed keeps council briefed; peer posts before launch fail closed
    steerCouncil(council, 'owner', 'Prefer IP65 enclosures.');
    expect(council.status).toBe('briefed');
    expect(council.briefRevision).toBe(2);
    expect(() =>
      submitContribution(council, { seatId: 'seat-a', expectedBriefRevision: 2, kind: 'answer', summary: 'early', body: 'leak' }),
    ).toThrow(/not launched/i);

    const launched = launchBriefedCouncil(council);
    expect(council.status).toBe('round1_blind');
    expect(launched).toHaveLength(2);
    expect(launched[0]!.briefRevision).toBe(2);
    expect(() => launchBriefedCouncil(council)).toThrow(/not 'briefed'/);
  });

  it('atomically persists and deletes attachment files via saveCouncilIfUnchanged fileOps', async () => {
    const store = new MemoryCouncilStore();
    const council = createCouncil({
      workspaceId: 'personal', title: 'Store FileOps', problem: 'Verify atomic fileOps in store.',
      deferStart: true, chairSeatId: 'chair-1',
      seats: [{ seatId: 'chair-1', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' }],
    });
    await store.createCouncilIfAbsent(council);
    const prevUpd = council.updatedAt;
    const prevCur = council.nextCursor;
    council.updatedAt = new Date(Date.parse(prevUpd) + 10).toISOString();
    council.nextCursor += 1;
    const file = {
      id: 'att_f1', councilId: council.id, workspaceId: 'personal' as const, filename: 'a.txt', mimeType: 'text/plain' as const,
      sizeBytes: 3, sha256: 'c'.repeat(64), dataBytes: Buffer.from('abc'), extractedText: 'abc', exifStripped: false, createdAt: council.updatedAt,
    };
    expect(await store.saveCouncilIfUnchanged(council, prevUpd, prevCur, 'council.evidence_added', 'owner', undefined, { added: [file] })).toBe(true);
    expect((await store.getAttachmentFile(council.id, 'att_f1'))?.extractedText).toBe('abc');

    // Cross-council or duplicate fileOps fail closed
    await expect(
      store.saveCouncilIfUnchanged(council, council.updatedAt, council.nextCursor, 'council.evidence_added', 'owner', undefined, {
        added: [{ ...file, councilId: 'CI-OTHER' }],
      }),
    ).rejects.toThrow(/does not match council/);
    await expect(
      store.saveCouncilIfUnchanged(council, council.updatedAt, council.nextCursor, 'council.evidence_added', 'owner', undefined, {
        added: [file],
      }),
    ).rejects.toThrow(/already exists/);

    const prevUpd2 = council.updatedAt;
    const prevCur2 = council.nextCursor;
    council.updatedAt = new Date(Date.parse(prevUpd2) + 10).toISOString();
    council.nextCursor += 1;
    expect(await store.saveCouncilIfUnchanged(council, prevUpd2, prevCur2, 'council.evidence_removed', 'owner', undefined, { deletedIds: ['att_f1'] })).toBe(true);
    expect(await store.getAttachmentFile(council.id, 'att_f1')).toBeNull();
  });
});
