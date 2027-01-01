import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { closeBlindRound, createCouncil, proposeDraft, submitContribution, type CouncilAttachment } from '@councilit/shared';
import { stripJpegExif } from '../src/attachments.js';
import { buildCouncilCompletionContract } from '../src/byoo.js';
import { buildVisionContactSheet } from '../src/image-normalize.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

function buildSmallJpeg(color: string): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'councilit-sheet-test-'));
  try {
    const out = join(dir, 'tile.jpg');
    const res = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=320x240:d=1`, '-frames:v', '1', out], { stdio: 'ignore' });
    if (res.status !== 0) throw new Error('ffmpeg color failed');
    return readFileSync(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Milestone 12.2: Contact Sheets & Honest evidenceVerification', () => {
  it('builds an EXIF-stripped 2x2 JPEG contact sheet for overflow vision images', async () => {
    if (!hasFfmpeg) return;
    const inputs = ['red', 'blue', 'green', 'yellow'].map((c, idx) => ({
      id: `att_${idx + 1}`,
      filename: `photo-${idx + 1}.jpg`,
      mimeType: 'image/jpeg' as const,
      bytes: buildSmallJpeg(c),
    }));
    const sheet = await buildVisionContactSheet(inputs, 1);
    expect(sheet).not.toBeNull();
    expect(sheet!.mimeType).toBe('image/jpeg');
    expect(sheet!.coveredIds).toEqual(['att_1', 'att_2', 'att_3', 'att_4']);
    expect(stripJpegExif(sheet!.buffer).stripped).toBe(false);

    // Animated WebP tiles are skipped (not collapsed to 1 frame) and excluded from coveredIds
    const animWebp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8X'), Buffer.alloc(14), Buffer.from('ANIM')]);
    const mixed = await buildVisionContactSheet([inputs[0]!, { id: 'att_anim', filename: 'clip.webp', mimeType: 'image/webp', bytes: animWebp }], 2);
    expect(mixed?.coveredIds).toEqual(['att_1']);
  });

  it('computes evidenceVerification with delivery, citation scanning, missing-required detection & Blind Round 1 masking', () => {
    const council = createCouncil({
      workspaceId: 'personal',
      title: 'Betty Ln Gate',
      problem: 'Compare rain-resistant gate operators using all photos and quotes.',
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'byok_api', role: 'chair' },
        { seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'byok_api', role: 'proposer' },
        { seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'byok_api', role: 'proposer' },
      ],
      allowPaidCloudSeats: true,
      budgetCapUsd: 10,
    });
    const atts: CouncilAttachment[] = [
      {
        id: 'att_req1', councilId: council.id, filename: 'wiring.jpg', mimeType: 'image/jpeg', sizeBytes: 120_000,
        sha256: 'a'.repeat(64), dataClass: 'personal_nonsensitive', restrictedSeats: null, tier: 'required',
        evidenceStatus: 'ready', pageImagePaths: [], exifStripped: true, createdAt: '2026-12-31T00:00:00.000Z',
      },
      {
        id: 'att_sup1', councilId: council.id, filename: 'site-15.jpg', mimeType: 'image/jpeg', sizeBytes: 110_000,
        sha256: 'b'.repeat(64), dataClass: 'personal_nonsensitive', restrictedSeats: null, tier: 'supporting',
        evidenceStatus: 'ready', pageImagePaths: [], exifStripped: true, createdAt: '2026-12-31T00:00:01.000Z',
      },
    ];
    council.attachments = atts;
    council.evidenceRevision = 2;
    council.seatEvidenceDelivery = {
      'cloud-claude': { manifestRevision: 2, deliveredDirectly: ['att_req1'], deliveredViaContactSheet: ['att_sup1'], omitted: [] },
      'cloud-openai': { manifestRevision: 2, deliveredDirectly: ['att_req1'], deliveredViaContactSheet: ['att_sup1'], omitted: [] },
      'hub-chair': { manifestRevision: 2, deliveredDirectly: ['att_req1'], deliveredViaContactSheet: ['att_sup1'], omitted: [] },
    };

    const caps = {
      runner: { online: false, capabilities: null },
      hostedProviders: { anthropic: true, openai: true, google: true },
      hasDevinWebhook: false,
    };

    // During Blind Round 1, peer callers get masked coverageBySeat, while authenticated owners see
    // delivery coverage (deliveredDirectly/contactSheet) with citedIds strictly masked until unsealed.
    const peerBlindContract = buildCouncilCompletionContract({
      council, warRoomBaseUrl: 'https://councilit.ai', capabilities: caps, includeChairDiagnostics: false,
    });
    expect(peerBlindContract.evidenceVerification.coverageBySeat).toEqual({});

    const blindContract = buildCouncilCompletionContract({
      council, warRoomBaseUrl: 'https://councilit.ai', capabilities: caps, includeChairDiagnostics: true,
    });
    expect(blindContract.evidenceVerification.requiredEvidenceDeliveredToAll).toBe(true);
    expect(blindContract.evidenceVerification.coverageBySeat['cloud-claude']?.deliveredDirectly).toEqual(['att_req1']);
    expect(blindContract.evidenceVerification.coverageBySeat['cloud-claude']?.citedIds).toEqual([]);

    submitContribution(council, {
      seatId: 'cloud-claude', expectedBriefRevision: 1, kind: 'proposal',
      summary: 'Recommend hydraulic operator', body: 'Based on wiring.jpg and site-15.jpg, choose hydraulic.',
    });
    submitContribution(council, {
      seatId: 'cloud-openai', expectedBriefRevision: 1, kind: 'proposal',
      summary: 'Recommend electromechanical', body: 'See att_req1 for conduit layout.',
    });
    if (council.status === 'round1_blind') closeBlindRound(council);
    proposeDraft(council, {
      chairSeatId: 'hub-chair', expectedBriefRevision: 1,
      markdown: '### Primary Recommendation\nUse sealed operator per wiring.jpg.',
      whatCouldChange: 'Conduit depth.', versionNote: 'v1', openCritiqueRound: false,
    });

    const unsealedContract = buildCouncilCompletionContract({
      council, warRoomBaseUrl: 'https://councilit.ai', capabilities: caps, includeChairDiagnostics: true,
    });
    expect(unsealedContract.evidenceVerification.requiredEvidenceDeliveredToAll).toBe(true);
    expect(unsealedContract.evidenceVerification.coverageBySeat['cloud-claude']?.citedIds).toEqual(['att_req1', 'att_sup1']);
    expect(unsealedContract.evidenceVerification.coverageBySeat['cloud-openai']?.citedIds).toEqual(['att_req1']);
    expect(unsealedContract.evidenceVerification.coverageBySeat['hub-chair']?.citedIds).toEqual(['att_req1']);

    // Adding a newer manifest revision without redelivery flags missing required evidence honestly
    council.evidenceRevision = 3;
    const staleEv = buildCouncilCompletionContract({
      council, warRoomBaseUrl: 'https://councilit.ai', capabilities: caps, includeChairDiagnostics: true,
    });
    expect(staleEv.evidenceVerification.requiredEvidenceDeliveredToAll).toBe(false);
    expect(staleEv.evidenceVerification.missingRequiredEvidence).toEqual(['att_req1']);

    // Non-owner views must not leak restricted attachment IDs in missingRequiredEvidence or truncatedFiles
    council.attachments.push({
      id: 'att_secret_restricted', councilId: council.id, filename: 'private-quote.pdf', mimeType: 'application/pdf', sizeBytes: 50_000,
      sha256: 'c'.repeat(64), dataClass: 'personal_nonsensitive', restrictedSeats: ['cloud-claude'], tier: 'required',
      evidenceStatus: 'truncated', pageImagePaths: [], exifStripped: false, createdAt: '2026-12-31T00:00:02.000Z',
    });
    const nonOwnerView = buildCouncilCompletionContract({
      council, warRoomBaseUrl: 'https://councilit.ai', capabilities: caps, includeChairDiagnostics: false,
    });
    expect(nonOwnerView.evidenceVerification.requiredEvidenceDeliveredToAll).toBe(false);
    expect(nonOwnerView.evidenceVerification.missingRequiredEvidence).not.toContain('att_secret_restricted');
    expect(nonOwnerView.evidenceVerification.truncatedFiles).not.toContain('att_secret_restricted');

    // Even when all unrestricted required items are delivered, a missing restricted required item prevents a false all-clear
    council.evidenceRevision = 2;
    const restrictedOnlyGap = buildCouncilCompletionContract({
      council, warRoomBaseUrl: 'https://councilit.ai', capabilities: caps, includeChairDiagnostics: false,
    });
    expect(restrictedOnlyGap.evidenceVerification.requiredEvidenceDeliveredToAll).toBe(false);
    expect(restrictedOnlyGap.evidenceVerification.missingRequiredEvidence).toEqual([]);
  });
});
