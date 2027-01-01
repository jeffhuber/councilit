import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Council, CouncilAttachment } from '@councilit/shared';
import { CitationChips, EvidenceLightbox, extractEvidenceCitations } from '../src/components/EvidenceLightbox';

function makeAttachment(overrides: Partial<CouncilAttachment> & Pick<CouncilAttachment, 'id' | 'filename'>): CouncilAttachment {
  return {
    councilId: 'CI-M14-TEST', mimeType: 'application/pdf', sizeBytes: 24_576, sha256: 'a'.repeat(64),
    dataClass: 'internal', restrictedSeats: null, tier: 'required', evidenceStatus: 'ready',
    pageImagePaths: [], exifStripped: false, createdAt: '2027-01-01T00:00:00.000Z', ...overrides,
  };
}

function makeCouncil(attachments: CouncilAttachment[]): Council {
  return {
    id: 'CI-M14-TEST', workspaceId: 'personal', projectId: null, title: 'Evidence Lightbox Test Council',
    problem: 'Evaluate site photos and lease terms.', category: 'general', dataClass: 'internal', mode: 'full',
    status: 'ready', paused: false, round: 1, maxRounds: 2, quorumCount: 2, budgetCapUsd: 2, briefRevision: 1,
    constraints: [], evaluationCriteria: [], chairSeatId: 'chair-1', seats: [], assignments: [], contributions: [],
    drafts: [], findings: [], signOffs: {}, ownerQueue: [], handoffTrace: [], attachments, seatCursors: {},
    seatMetrics: {}, evaluations: [], anonMap: {}, nextCursor: 1,
    createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
  };
}

describe('EvidenceLightbox & extractEvidenceCitations (M14.1b)', () => {
  const att1 = makeAttachment({ id: 'att_photo_1', filename: 'site-photo.jpg', mimeType: 'image/jpeg', sizeBytes: 153_600, tier: 'required', exifStripped: true });
  const att2 = makeAttachment({
    id: 'att_lease_2', filename: 'lease-agreement.pdf', mimeType: 'application/pdf', sizeBytes: 2_097_152,
    tier: 'supporting', pageCount: 14, extractedMarkdown: 'Clause 4.2: Tenant may renew for 24 months.\n<script>alert(1)</script>',
  });
  const att3 = makeAttachment({ id: 'att_short_3', filename: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 10_240, evidenceStatus: 'truncated' });

  it('matches filenames (longest-first), #N / Attachment #N / Evidence #N refs, IDs, deduplicates, rejects out-of-range, and parses pageHint', () => {
    const text = 'Compare SITE-PHOTO.JPG against Attachment #2 [Page 3]. Also see #1, Evidence #2 (p. 7), att_short_3, #99, and https://example.com/doc#2.';
    const cites = extractEvidenceCitations(text, [att1, att2, att3]);
    expect(cites.map((c) => ({ id: c.attachment.id, index: c.index, pageHint: c.pageHint }))).toEqual([
      { id: 'att_photo_1', index: 1, pageHint: undefined },
      { id: 'att_lease_2', index: 2, pageHint: 3 },
      { id: 'att_short_3', index: 3, pageHint: undefined },
    ]);

    expect(extractEvidenceCitations('Inspect site-photo.jpg for roof slope.', [att1, att3]).map((c) => c.attachment.id)).toEqual(['att_photo_1']);
    expect(
      extractEvidenceCitations('See #1 and #2 (p. 11) for details.', [att1, att2]).map((c) => ({ id: c.attachment.id, pageHint: c.pageHint })),
    ).toEqual([
      { id: 'att_photo_1', pageHint: undefined },
      { id: 'att_lease_2', pageHint: 11 },
    ]);
    // Do not misread Council It severity tags (P1/P2), next-sentence pages, or prefix hints for the next attachment.
    expect(extractEvidenceCitations('See lease-agreement.pdf for P1 risk.', [att1, att2])[0]?.pageHint).toBeUndefined();
    expect(extractEvidenceCitations('See #1. On page 3 another topic starts.', [att1, att2])[0]?.pageHint).toBeUndefined();
    expect(extractEvidenceCitations('Compare #1 and [Page 3] of #2.', [att1, att2]).map((c) => ({ id: c.attachment.id, pageHint: c.pageHint }))).toEqual([
      { id: 'att_photo_1', pageHint: undefined },
      { id: 'att_lease_2', pageHint: 3 },
    ]);
    expect(extractEvidenceCitations('Ignore #0 and #99.', [att1, att2])).toEqual([]);
  });

  it('renders CitationChips SSR markup with index, filename, and page hint', () => {
    const cites = extractEvidenceCitations('See site-photo.jpg and Attachment #2 [Page 3].', [att1, att2]);
    const html = renderToStaticMarkup(React.createElement(CitationChips, { citations: cites, onOpenAttachment: () => {} }));
    expect(html).toContain('#1');
    expect(html).toContain('site-photo.jpg');
    expect(html).toContain('#2');
    expect(html).toContain('lease-agreement.pdf');
    expect(html).toContain('p.3');
  });

  it('renders EvidenceLightbox for image, PDF with escaped extractedMarkdown, truncated warning, and null when closed', () => {
    const council = makeCouncil([att1, att2, att3]);
    const imageUris = new Map<string, string>([
      [att1.id, 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='],
      [att3.id, 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='],
    ]);
    const renderBox = (attachmentId: string | null) =>
      renderToStaticMarkup(React.createElement(EvidenceLightbox, { council, attachmentId, imageUris, ownerKey: '', onClose: () => {}, onSelectAttachment: () => {} }));

    expect(renderBox(null)).toBe('');
    expect(renderBox('nonexistent')).toBe('');

    const imgHtml = renderBox(att1.id);
    expect(imgHtml).toContain('role="dialog"');
    expect(imgHtml).toContain('aria-modal="true"');
    expect(imgHtml).toContain('site-photo.jpg');
    expect(imgHtml).toContain('Required');
    expect(imgHtml).toContain('EXIF stripped');
    expect(imgHtml).toContain('Untrusted reference data');
    expect(imgHtml).toContain('data:image/jpeg;base64,/9j/4AAQSkZJRg==');
    expect(imgHtml).toContain('Zoom');
    expect(imgHtml).toContain('Download original');
    expect(imgHtml).toContain('Next');

    const pdfHtml = renderBox(att2.id);
    expect(pdfHtml).toContain('lease-agreement.pdf');
    expect(pdfHtml).toContain('Supporting');
    expect(pdfHtml).toContain('14 pages');
    expect(pdfHtml).toContain('Clause 4.2: Tenant may renew for 24 months.');
    expect(pdfHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(pdfHtml).not.toContain('<script>');

    const truncHtml = renderBox(att3.id);
    expect(truncHtml).toContain('truncated');
    expect(truncHtml).not.toContain('data:image/svg+xml');
  });
});
