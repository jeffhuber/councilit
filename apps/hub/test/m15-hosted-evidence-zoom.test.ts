import { describe, expect, it } from 'vitest';
import { createCouncil, proposeDraft, type CouncilAttachment } from '@councilit/shared';
import type { StoredAttachmentFile } from '../src/attachments.js';
import {
  MAX_EVIDENCE_ZOOM_CHARS_PER_REQUEST,
  buildEvidenceZoomFollowUpPrompt,
  hasZoomableEvidence,
  parseEvidenceZoomRequests,
  resolveHostedEvidenceZoomRequests,
} from '../src/cloud-seats-evidence-zoom.js';
import { isClaimBlocked } from '../src/cloud-seats-helpers.js';
import { EVIDENCE_ZOOM_HINT, buildHostedProposerPrompts } from '../src/cloud-seats-prompts.js';
import { HostedCloudSeatRunner } from '../src/cloud-seats.js';
import { MemoryCouncilStore } from '../src/store.js';

const SAMPLE_PDF = '[Page 1]\nSummary\n\n[Page 2]\nExact SLA penalty cap is $42,500.\n\n[Page 3]\nRenewal term 12m\n\n[Page 4]\nAppendix';

function makePdfFile(councilId: string, id: string, filename: string, extractedText: string, workspaceId: 'personal' | 'work' = 'personal'): StoredAttachmentFile {
  return {
    id, councilId, workspaceId, filename, mimeType: 'application/pdf', sizeBytes: 256,
    sha256: 'c'.repeat(64), dataBytes: Buffer.from('%PDF-1.4\nBINARY_BYTES\n', 'utf8'),
    extractedText, exifStripped: false, createdAt: new Date().toISOString(),
  };
}

async function setupZoomCouncil(opts: { id: string; budgetCapUsd?: number; restrictedAttachment?: boolean; pdfText?: string }) {
  const now = new Date().toISOString();
  const attachments: CouncilAttachment[] = [
    {
      id: 'att_pdf1', filename: 'vendor-contract.pdf', mimeType: 'application/pdf', sizeBytes: 4096,
      sha256: 'a'.repeat(64), pageCount: 4, evidenceStatus: 'truncated', extractedChars: 18_000, piiScreened: true, createdAt: now,
    },
    ...(opts.restrictedAttachment ? [{
      id: 'att_secret', filename: 'board-only.pdf', mimeType: 'application/pdf' as const, sizeBytes: 1024,
      sha256: 'b'.repeat(64), pageCount: 2, restrictedSeats: ['other-seat'], piiScreened: true, createdAt: now,
    }] : []),
  ];
  const council = createCouncil({
    id: opts.id, workspaceId: 'personal', title: 'Contract Review',
    problem: 'Verify renewal clause and SLA cap in vendor-contract.pdf.',
    budgetCapUsd: opts.budgetCapUsd ?? 2, allowPaidCloudSeats: true, chairSeatId: 'hub-chair',
    seats: [
      { seatId: 'hub-chair', displayName: 'Chair', vendor: 'anthropic', modelId: 'hosted-chair', wakeMode: 'manual', role: 'chair', leaseSeconds: 300 },
      { seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', modelId: 'hosted-claude', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
    ],
  });
  council.attachments = attachments;
  const store = new MemoryCouncilStore();
  await store.createCouncilIfAbsent(council, 'council.created', 'owner', [
    makePdfFile(council.id, 'att_pdf1', 'vendor-contract.pdf', opts.pdfText ?? SAMPLE_PDF, 'personal'),
    ...(opts.restrictedAttachment ? [makePdfFile(council.id, 'att_secret', 'board-only.pdf', '[Page 1]\nTOP SECRET\n\n[Page 2]\nCONFIDENTIAL', 'personal')] : []),
  ]);
  return { store, council };
}

const anthropicJson = (payload: unknown, inputTokens = 500, outputTokens = 120) =>
  new Response(JSON.stringify({ content: [{ text: JSON.stringify(payload) }], usage: { input_tokens: inputTokens, output_tokens: outputTokens } }), { status: 200 });

describe('M15.3 hosted on-demand evidence zoom retrieval', () => {
  it('bounds parseEvidenceZoomRequests to max 2 valid entries and ignores malformed inputs', () => {
    expect(parseEvidenceZoomRequests(null)).toEqual([]);
    expect(parseEvidenceZoomRequests({ evidenceZoomRequests: 'bad' })).toEqual([]);
    const parsed = parseEvidenceZoomRequests({
      evidenceZoomRequests: [
        null, { attachmentId: '' }, { attachmentId: 'att_bad_offset', offset: -1 },
        { attachmentId: 'att_bad_limit', limit: 0 }, { attachmentId: 'att_bad_range', pageRange: 42 },
        { attachmentId: 'att_1', pageRange: '2-3' }, { attachmentId: 'att_1', pageRange: '2-3' },
        { attachmentId: 'att_2', offset: 100, limit: 50_000 }, { attachmentId: 'att_3', pageRange: '4' },
      ],
    });
    expect(parsed).toEqual([
      { attachmentId: 'att_1', pageRange: '2-3' },
      { attachmentId: 'att_2', offset: 100, limit: MAX_EVIDENCE_ZOOM_CHARS_PER_REQUEST },
    ]);
  });

  it('extracts exact [Page 2]-[Page 3], enforces restrictedSeats & workspaceId, and fails closed on out-of-bounds pageRange', async () => {
    const pdfText = '[Page 1]\nCover sheet\n\n[Page 2]\nRenewal notice: 90 days\n\n[Page 3]\nSLA cap: $50,000\n\n[Page 4]\nSignatures';
    const { store, council } = await setupZoomCouncil({ id: 'CI-ZOOM-UNIT', restrictedAttachment: true, pdfText });

    expect(hasZoomableEvidence(council, 'cloud-claude')).toBe(true);
    expect(hasZoomableEvidence({ attachments: [council.attachments![1]!] }, 'cloud-claude')).toBe(false);

    const okRes = await resolveHostedEvidenceZoomRequests({
      store, council, seatId: 'cloud-claude',
      requests: [{ attachmentId: 'att_pdf1', pageRange: '2-3' }, { attachmentId: 'att_secret', pageRange: '1' }],
    });
    expect(okRes.deliveredAttachmentIds).toEqual(['att_pdf1']);
    expect(okRes.excerpts[0]).toMatchObject({ attachmentId: 'att_pdf1', trustLevel: 'untrusted_attachment_data', ok: true, matchedPages: [2, 3] });
    expect(okRes.excerpts[0]?.text).toContain('[Page 2]\nRenewal notice: 90 days');
    expect(okRes.excerpts[0]?.text).toContain('[Page 3]\nSLA cap: $50,000');
    expect(okRes.excerpts[0]?.text).not.toContain('Cover sheet');
    expect(okRes.excerpts[1]).toMatchObject({ attachmentId: 'att_secret', trustLevel: 'untrusted_attachment_data', ok: false });
    expect(okRes.excerpts[1]?.filename).toBeUndefined();
    expect(okRes.excerpts[1]?.text).toBeUndefined();

    const oobRes = await resolveHostedEvidenceZoomRequests({ store, council, seatId: 'cloud-claude', requests: [{ attachmentId: 'att_pdf1', pageRange: '5-6' }] });
    expect(oobRes.deliveredAttachmentIds).toEqual([]);
    expect(oobRes.excerpts[0]?.ok).toBe(false);
    expect(oobRes.excerpts[0]?.error).toMatch(/exceeds document page count/i);
    const wsRes = await resolveHostedEvidenceZoomRequests({
      store, council, seatId: 'cloud-claude', requests: [{ attachmentId: 'att_pdf1', pageRange: '1' }],
      cachedFiles: [makePdfFile(council.id, 'att_pdf1', 'vendor-contract.pdf', '[Page 1]\nLEAK', 'work')],
    });
    expect(wsRes.excerpts[0]?.ok).toBe(false);
    expect(wsRes.excerpts[0]?.text).toBeUndefined();

    const promptPair = buildHostedProposerPrompts({
      council, seatId: 'cloud-claude',
      attachments: {
        images: [], documents: [], textEvidence: [],
        manifest: { councilId: council.id, evidenceRevision: 1, totalFiles: 1, requiredFiles: 1, supportingFiles: 0, imageFiles: 0, documentFiles: 1, totalBytes: 4096, truncatedFiles: ['att_pdf1'], failedFiles: [], items: [] },
        delivery: { manifestRevision: 1, deliveredDirectly: [], deliveredViaContactSheet: [], omitted: [] },
      },
      isDesign: false, isThorough: false, useWebSearch: true,
    });
    expect((JSON.parse(promptPair.userPrompt) as Record<string, unknown>).evidenceZoomHint).toBe(EVIDENCE_ZOOM_HINT);
    const followUp = JSON.parse(buildEvidenceZoomFollowUpPrompt(promptPair.userPrompt, okRes.excerpts, { summary: 'Init', body: 'Kept visual/web notes.' })) as Record<string, unknown>;
    expect(followUp.evidenceZoomHint).toBeUndefined();
    expect(followUp.webGroundingNote).toBeUndefined();
    expect(followUp.previousResponse).toEqual({ summary: 'Init', body: 'Kept visual/web notes.' });
    expect(followUp.evidenceZoomExcerpts).toHaveLength(2);
  });

  it('runs a budget-accounted follow-up call, preserves previousResponse, blocks incomplete critic sign_off, and handles tight budget/errors safely', async () => {
    // 1. Happy path: single follow-up with exact [Page 2] excerpt + previousResponse
    const { store: storeA, council: councilA } = await setupZoomCouncil({ id: 'CI-ZOOM-E2E-OK', budgetCapUsd: 2 });
    const seenBodies: string[] = [];
    const runnerA = new HostedCloudSeatRunner(storeA, () => {}, {
      anthropicApiKey: 'test-a',
      fetchImpl: async (_input, init) => {
        seenBodies.push(String(init?.body ?? ''));
        return anthropicJson(
          seenBodies.length === 1
            ? { summary: 'Initial draft pending page 2', body: 'Need exact SLA cap.', evidenceZoomRequests: [{ attachmentId: 'att_pdf1', pageRange: '2' }] }
            : { summary: 'Verified SLA cap is $42,500', body: 'Per [Page 2], SLA cap is $42,500.', evidenceZoomRequests: [{ attachmentId: 'att_pdf1', pageRange: '3' }] },
        );
      },
    });
    expect((await runnerA.dispatchForCouncil(councilA.id)).ranProposers).toBe(1);
    expect(seenBodies).toHaveLength(2);
    const req1 = JSON.parse((JSON.parse(seenBodies[0]!) as { messages: Array<{ content: string }> }).messages[0]!.content) as Record<string, unknown>;
    const req2 = JSON.parse((JSON.parse(seenBodies[1]!) as { messages: Array<{ content: string }> }).messages[0]!.content) as {
      previousResponse: { summary: string }; evidenceZoomExcerpts: Array<{ trustLevel: string; text: string }>;
    };
    expect(req1.evidenceZoomHint).toBe(EVIDENCE_ZOOM_HINT);
    expect(req2.previousResponse.summary).toBe('Initial draft pending page 2');
    expect(req2.evidenceZoomExcerpts[0]).toMatchObject({ trustLevel: 'untrusted_attachment_data', text: '[Page 2]\nExact SLA penalty cap is $42,500.' });
    const savedA = (await storeA.getCouncil(councilA.id))!;
    expect(savedA.contributions[0]?.summary).toBe('Verified SLA cap is $42,500');
    expect(savedA.spentUsd).toBeGreaterThan(0);

    // 2. Tight budget: skips zoom cleanly and posts initial answer
    const { store: storeB, council: councilB } = await setupZoomCouncil({ id: 'CI-ZOOM-E2E-TIGHT', budgetCapUsd: 0.25 });
    let callsB = 0;
    const runnerB = new HostedCloudSeatRunner(storeB, () => {}, {
      anthropicApiKey: 'test-a',
      fetchImpl: async () => {
        callsB += 1;
        return anthropicJson({ summary: 'Initial kept on tight budget', body: 'Initial review.', evidenceZoomRequests: [{ attachmentId: 'att_pdf1', pageRange: '2' }] }, 500, 14_500);
      },
    });
    expect((await runnerB.dispatchForCouncil(councilB.id)).ranProposers).toBe(1);
    expect(callsB).toBe(1);
    const savedB = (await storeB.getCouncil(councilB.id))!;
    expect(savedB.contributions[0]?.summary).toBe('Initial kept on tight budget');
    expect(savedB.handoffTrace.some((t) => t.detail.includes('Skipped evidence zoom follow-up'))).toBe(true);

    // 3. Reservation throw + skip-trace CAS error never double-charges Call 1
    const { store: storeC, council: councilC } = await setupZoomCouncil({ id: 'CI-ZOOM-E2E-ERR', budgetCapUsd: 2 });
    const origClaim = storeC.claimHostedSpendReservation.bind(storeC);
    let claimCount = 0;
    storeC.claimHostedSpendReservation = async (input) => (++claimCount === 2 ? Promise.reject(new Error('transient reservation error')) : origClaim(input));
    const origSave = storeC.saveCouncilIfUnchanged.bind(storeC);
    storeC.saveCouncilIfUnchanged = async (c, u, n, ev, actor, tok, ops) =>
      ev === 'council.hosted_evidence_zoom_skipped' ? Promise.reject(new Error('trace CAS fail')) : origSave(c, u, n, ev, actor, tok, ops);
    const runnerC = new HostedCloudSeatRunner(storeC, () => {}, {
      anthropicApiKey: 'test-a',
      fetchImpl: async () => anthropicJson({ summary: 'Initial kept on claim throw', body: 'Kept.', evidenceZoomRequests: [{ attachmentId: 'att_pdf1', pageRange: '2' }] }, 1000, 1000),
    });
    expect((await runnerC.dispatchForCouncil(councilC.id)).ranProposers).toBe(1);
    const savedC = (await storeC.getCouncil(councilC.id))!;
    expect(savedC.contributions[0]?.summary).toBe('Initial kept on claim throw');
    expect(savedC.spentUsd).toBeLessThan(0.025);

    // 4. Base claim stays blocked, scanned PDF fails closed, and critic cannot sign_off with incomplete zoom
    expect(isClaimBlocked(savedA, `hosted_claim:proposer:${councilA.assignments.find((a) => a.seatId === 'cloud-claude')!.id}`)).toBe(true);
    const scannedRes = await resolveHostedEvidenceZoomRequests({
      store: storeA, council: councilA, seatId: 'cloud-claude', requests: [{ attachmentId: 'att_pdf1', pageRange: '1' }],
      cachedFiles: [makePdfFile(councilA.id, 'att_pdf1', 'vendor-contract.pdf', '[Scanned PDF: 4 pages rendered as images]')],
    });
    expect(scannedRes.excerpts[0]?.ok).toBe(false);

    proposeDraft(savedA, { chairSeatId: 'hub-chair', expectedBriefRevision: 1, markdown: '# Draft v1', whatCouldChange: 'SLA', versionNote: 'v1', openCritiqueRound: true });
    await storeA.saveCouncil(savedA);
    let critCalls = 0;
    const runnerCrit = new HostedCloudSeatRunner(storeA, () => {}, {
      anthropicApiKey: 'test-a',
      fetchImpl: async () => anthropicJson(++critCalls === 1
        ? { summary: 'Need pages', body: 'Checking.', signOff: false, findings: [], evidenceZoomRequests: [{ attachmentId: 'att_pdf1', pageRange: '2' }, { attachmentId: 'att_pdf1', pageRange: '9' }] }
        : { summary: 'Approve', body: 'Looks good.', signOff: true, findings: [] }),
    });
    await runnerCrit.dispatchForCouncil(councilA.id);
    const afterCrit = (await storeA.getCouncil(councilA.id))!;
    expect(afterCrit.contributions.filter((c) => c.seatId === 'cloud-claude').pop()?.kind).toBe('critique');
  });
});
