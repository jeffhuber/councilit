import { describe, expect, it } from 'vitest';
import { createCouncil } from '@councilit/shared';
import {
  VISION_IMAGE_TOKEN_ESTIMATE,
  appendClaimRelease,
  estimateDocumentsTokens,
  estimateMaxCallCostUsd,
  extractJsonObject,
  getOutstandingReservedUsd,
  isClaimBlocked,
  parseClaimDetail,
  parseCriticJson,
  parseProposerJson,
} from '../src/cloud-seats-helpers.js';
import { estimateMaxCallCostUsd as reExportedEstimate } from '../src/cloud-seats.js';

describe('M15.1 cloud-seats-helpers extraction', () => {
  it('re-exports estimateMaxCallCostUsd from cloud-seats.ts and estimates document tokens', () => {
    expect(reExportedEstimate).toBe(estimateMaxCallCostUsd);
    const docs = [
      { id: 'd1', filename: 'a.pdf', mimeType: 'application/pdf' as const, base64: '', sizeBytes: 100, pageCount: 2, extractedChars: 500 },
      { id: 'd2', filename: 'b.pdf', mimeType: 'application/pdf' as const, base64: '', sizeBytes: 100, pageCount: 3, extractedChars: 200, truncatedText: true },
    ];
    expect(estimateDocumentsTokens(docs)).toBe(2 * VISION_IMAGE_TOKEN_ESTIMATE + 500 + 3 * 16_384);
    expect(estimateMaxCallCostUsd('openai', 'gpt-4.1', 'sys', 'usr', 1000, 1, true, false, docs)).toBeGreaterThan(0);
  });

  it('parses fenced JSON, strips Anthropic cite tags, and validates proposer/critic payloads', () => {
    const fenced = 'Here is the JSON:\n```json\n{"summary":"ok <cite index=\\"1\\">a</cite>","body":"details"}\n```';
    expect(extractJsonObject(fenced, true)).toEqual({ summary: 'ok a', body: 'details' });
    expect(parseProposerJson(fenced, false, true)).toEqual({ ok: true, summary: 'ok a', body: 'details', artifactHtml: undefined });
    expect(parseProposerJson(fenced, true, true).ok).toBe(false);

    const criticRaw = JSON.stringify({
      summary: 'needs fix',
      body: 'review',
      signOff: false,
      findings: [{ severity: 'P1', summary: 'bug', evidence: 'line 1', proposedFix: 'fix it', citedUrls: ['https://example.com', 123] }],
    });
    const parsedCritic = parseCriticJson(criticRaw);
    expect(parsedCritic.ok).toBe(true);
    if (parsedCritic.ok) {
      expect(parsedCritic.findings[0]?.citedUrls).toEqual(['https://example.com']);
    }
    expect(parseCriticJson('{"summary":"x","body":"y","findings":[{"severity":"P9","summary":"a","evidence":"b","proposedFix":"c"}]}').ok).toBe(false);
  });

  it('tracks hosted claim reservations, pause releases, and terminal releases accurately', () => {
    expect(parseClaimDetail('other')).toBeNull();
    expect(parseClaimDetail('hosted_claim:k1|reserve=1.25')).toEqual({ key: 'hosted_claim:k1', reserveUsd: 1.25 });
    expect(parseClaimDetail('hosted_claim:k2')).toEqual({ key: 'hosted_claim:k2', reserveUsd: 0 });

    const council = createCouncil({
      title: 'Test claims',
      problem: 'Check reservations',
      workspaceId: 'personal',
      allowPaidCloudSeats: true,
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'anthropic', modelId: 'hosted-chair', wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
        { seatId: 'seat-1', displayName: 'Claude', vendor: 'anthropic', modelId: 'hosted-claude', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 },
      ],
    });
    const key = 'hosted_claim:r1:seat-1';
    council.handoffTrace.push({
      id: 'tr_1',
      councilId: council.id,
      seatId: 'seat-1',
      round: 1,
      stage: 'wake_sent',
      detail: `${key}|reserve=2.5`,
      createdAt: new Date().toISOString(),
    });
    expect(isClaimBlocked(council, key)).toBe(true);
    expect(getOutstandingReservedUsd(council)).toBeCloseTo(2.5);

    appendClaimRelease(council, council.id, 'seat-1', key, true);
    expect(isClaimBlocked(council, key)).toBe(false);
    expect(getOutstandingReservedUsd(council)).toBe(0);

    appendClaimRelease(council, council.id, 'seat-1', key, false);
    const traceLen = council.handoffTrace.length;
    appendClaimRelease(council, council.id, 'seat-1', key, false);
    expect(council.handoffTrace.length).toBe(traceLen);
    expect(isClaimBlocked(council, key)).toBe(true);
  });
});
