import { describe, expect, it } from 'vitest';
import {
  createCouncil, extractEvidencePageRange, parsePageRange, proposeDraft, ProtocolError,
  submitContribution, validateEvidenceCitations, type CouncilAttachment,
} from '../src/index.js';

const SEATS = [
  { seatId: 'chair-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api' as const, role: 'chair' as const, vendorVerified: true },
  { seatId: 'seat-openai', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1', wakeMode: 'byok_api' as const, vendorVerified: true },
  { seatId: 'seat-gemini', displayName: 'Gemini', vendor: 'google', modelId: 'gemini-2.5-pro', wakeMode: 'byok_api' as const, vendorVerified: true },
];

const att = (id: string, filename: string, extra?: Partial<CouncilAttachment>): CouncilAttachment => ({
  id, filename, councilId: 'CI-M15-01', mimeType: 'application/pdf', sizeBytes: 4096, sha256: 'abc123',
  dataClass: 'personal_nonsensitive', restrictedSeats: null, pageImagePaths: [], exifStripped: false,
  createdAt: '2027-01-01T00:00:00.000Z', ...extra,
});

function setupCouncil(opts?: { openCritiqueRound?: boolean }) {
  const council = createCouncil({
    id: 'CI-M15-01', workspaceId: 'personal', title: 'M15 Evidence Phase B',
    problem: 'Evaluate contractor bids against updated specs.', allowPaidCloudSeats: true,
    chairSeatId: 'chair-claude', seats: SEATS,
  });
  council.attachments.push(
    att('att_bid_pdf1', 'vendor-bid.pdf', { pageCount: 5 }),
    att('att_secret_01', 'private-note.pdf', { pageCount: 3, restrictedSeats: ['seat-openai'] }),
  );
  submitContribution(council, { seatId: 'seat-openai', expectedBriefRevision: 1, kind: 'proposal', summary: 'P1', body: 'OpenAI cites att_bid_pdf1 (p. 2).' });
  submitContribution(council, { seatId: 'seat-gemini', expectedBriefRevision: 1, kind: 'proposal', summary: 'P2', body: 'Gemini proposal.' });
  const draft = proposeDraft(council, {
    chairSeatId: 'chair-claude', expectedBriefRevision: 1,
    markdown: '# Synthesis\nSee att_bid_pdf1 (p. 2) and vendor-bid.pdf [Page 4].',
    whatCouldChange: 'Updated invoice.', versionNote: 'v1', openCritiqueRound: opts?.openCritiqueRound,
  });
  return { council, draft };
}

describe('M15.3a-1: parsePageRange & extractEvidencePageRange', () => {
  it('parses, deduplicates, sorts valid ranges, and fails closed on invalid inputs', () => {
    expect(parsePageRange('5, 1-3, 2, 3-4')).toEqual({ ok: true, pages: [1, 2, 3, 4, 5] });
    expect(parsePageRange('1-50')).toEqual({ ok: true, pages: Array.from({ length: 50 }, (_, i) => i + 1) });
    expect(parsePageRange('2-4', 5)).toEqual({ ok: true, pages: [2, 3, 4] });
    for (const bad of ['', ' ', '0', '-1', '5-2', '1,,2', '1,', '1-a', 'p.1-2', '1-51', '10001', '1-30, 31-51']) {
      expect(parsePageRange(bad).ok).toBe(false);
    }
    expect(parsePageRange(Array.from({ length: 21 }, (_, i) => String(i + 1)).join(',')).ok).toBe(false);
    expect(parsePageRange('1-6', 5)).toEqual({ ok: false, error: expect.stringContaining('exceeds document page count (5)') });
  });

  it('extracts requested PDF pages without splitting on inline prose mentions and keeps single-page preamble', () => {
    const pdfText = '[Page 1]\nCover\n[Page 2] is referenced here.\n\n[Page 4]\nPricing table';
    expect(extractEvidencePageRange(pdfText, '4, 1-2', 5)).toEqual({
      ok: true, pages: [1, 2, 4], matchedPages: [1, 4], missingPages: [2], text: pdfText,
    });
    expect(extractEvidencePageRange(pdfText, '1-6', 5).ok).toBe(false);
    expect(extractEvidencePageRange('Intro\n[Page 1]\nBody', '1', 1)).toEqual({
      ok: true, pages: [1], matchedPages: [1], missingPages: [], text: '[Page 1]\nIntro\nBody',
    });
  });
});

describe('M15.3a-1: validateEvidenceCitations & Quorate proposeDraft enforcement', () => {
  it('validates IDs, markdown emphasis, restricted IDs/filenames, multi-page bounds, and ignores plain prose', () => {
    const { council } = setupCouncil();
    expect(validateEvidenceCitations(council, ['Plain prose (p. 99). Also att_bid_pdf1 (p. 2), att_bid_pdf1#page=5, _vendor-bid.pdf_ [Page 3].'], { seatId: 'chair-claude' }))
      .toEqual({ validAttachmentIds: ['att_bid_pdf1'], unknownAttachmentIds: [], restrictedAttachmentIds: [], outOfRangePages: [] });
    const bad = validateEvidenceCitations(council, [
      'Hallucinated _att_1_, __att_foo__, att_missing123, restricted _private-note.pdf_, _att_secret_01_, _att_bid_pdf1_ (**pp. 2, 9**, table 2), and **vendor-bid.pdf**, **p. 12**.',
    ], { seatId: 'chair-claude' });
    expect(bad.unknownAttachmentIds).toEqual(['att_1', 'att_foo', 'att_missing123']);
    expect(bad.restrictedAttachmentIds).toEqual(['att_secret_01']);
    expect(bad.outOfRangePages).toEqual([
      { attachmentId: 'att_bid_pdf1', filename: 'vendor-bid.pdf', page: 9, pageCount: 5 },
      { attachmentId: 'att_bid_pdf1', filename: 'vendor-bid.pdf', page: 12, pageCount: 5 },
    ]);
  });

  it('rejects proposeDraft on hallucinated, restricted, or out-of-range citations across markdown, whatCouldChange, and dispositions without mutating state', () => {
    const { council, draft } = setupCouncil({ openCritiqueRound: true });
    submitContribution(council, {
      seatId: 'seat-openai', expectedBriefRevision: 1, expectedDraftHash: draft.draftHash, kind: 'critique', summary: 'Pricing', body: 'Verify tax.',
      findings: [{ id: 'f_price', severity: 'P1', summary: 'Missing tax', evidence: 'vendor-bid.pdf p. 4', proposedFix: 'Add tax' }],
    });
    submitContribution(council, { seatId: 'seat-gemini', expectedBriefRevision: 1, expectedDraftHash: draft.draftHash, kind: 'sign_off', summary: 'OK', body: 'LGTM.' });
    const base = { chairSeatId: 'chair-claude', expectedBriefRevision: 1, expectedDraftHash: draft.draftHash, markdown: '# Revised\nUpdated per att_bid_pdf1 [Page 4].', whatCouldChange: 'Tax.', versionNote: 'v2' };
    for (const [override, pat] of [
      [{ dispositions: [{ findingId: 'f_price', decision: 'accepted' as const, reason: 'Confirmed in att_1.' }] }, /att_1/],
      [{ dispositions: [{ findingId: 'f_price', decision: 'accepted' as const, reason: 'Checked att_secret_01.' }] }, /restricted attachment/],
      [{ dispositions: [{ findingId: 'f_price', decision: 'accepted' as const, reason: 'Confirmed in att_bid_pdf1#page=9.' }] }, /p\. 9/],
      [{ whatCouldChange: 'New quote in att_bogus.', dispositions: [{ findingId: 'f_price', decision: 'accepted' as const, reason: 'Verified.' }] }, /att_bogus/],
    ] as const) {
      let caught: unknown;
      try { proposeDraft(council, { ...base, ...override }); } catch (e) { caught = e; }
      expect((caught as ProtocolError)?.code).toBe('INVALID_EVIDENCE_CITATION');
      expect((caught as Error).message).toMatch(pat);
      expect(council.drafts).toHaveLength(1);
    }
    expect(proposeDraft(council, { ...base, dispositions: [{ findingId: 'f_price', decision: 'accepted', reason: 'Added tax per att_bid_pdf1 (p. 4).' }] }).version).toBe(2);
  });
});
