import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LandingSamplePlayback, SAMPLE_PLAYBACK_STAGES } from '../src/components/LandingSamplePlayback';
import {
  EVIDENCE_ACCEPT_ATTR,
  LandingView,
  MAX_STAGED_EVIDENCE_BYTES,
  MAX_STAGED_EVIDENCE_FILES,
  mergeStagedEvidence,
  parseStagedEvidence,
  PENDING_EVIDENCE_STORAGE_KEY,
  validateStagedFile,
} from '../src/components/LandingView';

const BASE_PROPS: Parameters<typeof LandingView>[0] = {
  googleSignInEnabled: true,
  magicLinkEnabled: true,
  needsBootstrap: false,
  inviteCode: 'ci_inv_1234567890abcdef1234',
  invitePreview: { valid: true, label: 'Early Beta', maxCouncils: 20, creditCapUsd: 20, remainingUses: 1 },
  magicEmail: '',
  magicBusy: false,
  magicNotice: null,
  ownerKey: '',
  showKeyLogin: false,
  onMagicEmailChange: () => {},
  onMagicSubmit: () => {},
  onOwnerKeyChange: () => {},
  onToggleKeyLogin: () => {},
  onOpenBootstrap: () => {},
};

describe('LandingView evidence dropzone & zero-auth sample playback (M14.2a)', () => {
  it('renders decision box, client-side evidence dropzone, sample playback, invite banner, and auth CTAs', () => {
    const html = renderToStaticMarkup(React.createElement(LandingView, BASE_PROPS));
    for (const expected of [
      'Get independent second opinions before you decide.',
      'What decision are you weighing?',
      'Drop photos, bids, or PDFs',
      'Staged locally for your council after sign-in',
      `accept="${EVIDENCE_ACCEPT_ATTR}"`,
      'Beta Invite Active',
      '20 free councils',
      '/auth/google/start?invite=ci_inv_1234567890abcdef1234',
      'Email sign-in link',
      'Admin / CLI token',
      'How a Council Works',
      'Locked until all answer — zero groupthink',
    ]) {
      expect(html).toContain(expected);
    }
  });

  it('validates staged evidence file types, charset MIME params, size caps, deduplication, 10-file cap, and storage parsing', () => {
    expect(PENDING_EVIDENCE_STORAGE_KEY).toBe('councilit_pending_evidence');
    expect(validateStagedFile({ name: '../roof-bid.pdf', size: 245_000, type: 'application/pdf' })).toEqual({
      ok: true,
      item: { name: 'roof-bid.pdf', sizeBytes: 245_000, mimeType: 'application/pdf', note: '' },
    });
    expect(validateStagedFile({ name: 'notes.md', size: 1200, type: '' }).ok).toBe(true);
    expect(validateStagedFile({ name: 'data.csv', size: 512, type: 'text/csv; charset=utf-8' })).toEqual({
      ok: true,
      item: { name: 'data.csv', sizeBytes: 512, mimeType: 'text/csv', note: '' },
    });
    expect(validateStagedFile({ name: '.pdf', size: 1024, type: 'application/pdf' }).ok).toBe(false);
    expect(validateStagedFile({ name: 'malware.exe', size: 1024, type: 'application/octet-stream' }).ok).toBe(false);
    expect(validateStagedFile({ name: 'spoof.png', size: 1024, type: 'image/svg+xml' }).ok).toBe(false);
    expect(validateStagedFile({ name: 'empty.txt', size: 0, type: 'text/plain' }).ok).toBe(false);
    expect(validateStagedFile({ name: 'huge.pdf', size: MAX_STAGED_EVIDENCE_BYTES + 1, type: 'application/pdf' }).ok).toBe(false);

    const deduped = mergeStagedEvidence([], [
      { name: 'photo-1.jpg', size: 10_000, type: 'image/jpeg' },
      { name: 'PHOTO-1.JPG', size: 10_000, type: 'image/jpeg' },
    ]);
    expect(deduped.items).toHaveLength(1);
    expect(deduped.error).toBeNull();

    const batch = Array.from({ length: MAX_STAGED_EVIDENCE_FILES + 2 }, (_, i) => ({
      name: `photo-${i + 1}.jpg`, size: 10_000 + i, type: 'image/jpeg',
    }));
    const merged = mergeStagedEvidence([], batch);
    expect(merged.items).toHaveLength(MAX_STAGED_EVIDENCE_FILES);
    expect(merged.error).toContain('Up to 10 files');

    expect(parseStagedEvidence('not-json')).toEqual([]);
    expect(parseStagedEvidence(JSON.stringify([
      { name: 'quote.pdf', sizeBytes: 4096, mimeType: 'application/pdf', note: 'Contractor A' },
      { name: 'bad.svg', sizeBytes: 100, mimeType: 'image/svg+xml', note: '' },
    ]))).toEqual([{ name: 'quote.pdf', sizeBytes: 4096, mimeType: 'application/pdf', note: 'Contractor A' }]);
  });

  it('renders all 4 LandingSamplePlayback stages deterministically in SSR and clamps out-of-range indices', () => {
    expect(SAMPLE_PLAYBACK_STAGES).toHaveLength(4);
    const s0 = renderToStaticMarkup(React.createElement(LandingSamplePlayback, { initialStage: -5 }));
    for (const expected of ['0:14', 'Claude', 'OpenAI', 'Gemini', 'Grok', '--vendor-anthropic', '--vendor-openai', '--vendor-google', '--vendor-xai', 'Locked until all answer — zero groupthink', 'Auto-play']) {
      expect(s0).toContain(expected);
    }

    const s1 = renderToStaticMarkup(React.createElement(LandingSamplePlayback, { initialStage: 1 }));
    expect(s1).toContain('0:22');
    expect(s1).toContain('Buy CPO Hybrid');
    expect(s1).toContain('Lease EV');
    expect(s1).toContain('2-2 split exposed');

    const s2 = renderToStaticMarkup(React.createElement(LandingSamplePlayback, { initialStage: 2 }));
    expect(s2).toContain('0:41');
    expect(s2).toContain('P1 Caught');
    expect(s2).toContain('Missing 4-year insurance + Level-2 charger install ($3,100)');
    expect(s2).toContain('Accepted by Chair');

    const s3 = renderToStaticMarkup(React.createElement(LandingSamplePlayback, { initialStage: 99 }));
    expect(s3).toContain('0:54');
    expect(s3).toContain('Verified Decision Brief');
    expect(s3).toContain('+1 P1 blind spot caught · 4/4 vendors converged');
    expect(s3).toContain('href="/demo"');
    expect(s3).toContain('View full interactive /demo →');
  });
});
