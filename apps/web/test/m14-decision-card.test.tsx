import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Council } from '@councilit/shared';
import {
  buildDecisionCardSvg,
  DecisionCardPreview,
  extractPrimaryRecommendation,
} from '../src/components/DecisionCard';
import { ShareExportModal } from '../src/components/ShareExportModal';

function makeCouncil(overrides: Partial<Council> = {}): Council {
  return {
    id: 'CI-CARD-01', workspaceId: 'personal', title: 'Choose Primary Database Engine',
    problem: 'Evaluate Postgres vs SQLite for multi-region hub deployment.',
    category: 'strategy', dataClass: 'personal_nonsensitive', mode: 'live', status: 'accepted',
    paused: false, round: 2, maxRounds: 3, quorumCount: 2, budgetCapUsd: 5, briefRevision: 1,
    constraints: [], evaluationCriteria: [], criteriaLocked: true, chairSeatId: 'chair-claude',
    seats: [
      { seatId: 'chair-claude', displayName: 'Claude Chair', vendor: 'anthropic', modelId: 'claude-sonnet', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 900 },
      { seatId: 'prop-openai', displayName: 'GPT Proposer', vendor: 'openai', modelId: 'gpt-5', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 900 },
      { seatId: 'prop-google', displayName: 'Gemini Proposer', vendor: 'google', modelId: 'gemini-2.5-pro', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 900 },
    ],
    assignments: [],
    contributions: [
      {
        id: 'c1', councilId: 'CI-CARD-01', assignmentId: 'a1', seatId: 'prop-openai', vendor: 'openai', modelId: 'gpt-5',
        round: 1, briefRevision: 1, kind: 'proposal', summary: 'Use Postgres', body: 'Use Postgres with read replicas.',
        contentHash: 'h1', sealed: false, stale: false, findings: [], createdAt: '2026-12-20T00:00:00.000Z', cursor: 1,
      },
      {
        id: 'c2', councilId: 'CI-CARD-01', assignmentId: 'a2', seatId: 'prop-google', vendor: 'google', modelId: 'gemini-2.5-pro',
        round: 1, briefRevision: 1, kind: 'proposal', summary: 'Use Postgres + PgBouncer', body: 'Add connection pooling.',
        contentHash: 'h2', sealed: false, stale: false, findings: [], createdAt: '2026-12-20T00:01:00.000Z', cursor: 2,
      },
    ],
    drafts: [
      {
        version: 2, councilId: 'CI-CARD-01', briefRevision: 1, chairSeatId: 'chair-claude',
        markdown: '# Decision Brief\n\n## Primary Recommendation\nAdopt **managed Postgres** with `PgBouncer` per [Railway docs](https://railway.com/docs). It handles concurrent writes safely.\n\n## Alternatives\nSQLite lacks multi-writer durability.',
        whatCouldChange: 'Single-node local deployment.', versionNote: 'Incorporated pooling catch.',
        draftHash: 'abcdef1234567890', dispositions: [], createdAt: '2026-12-20T00:10:00.000Z',
      },
    ],
    findings: [
      {
        id: 'f1', councilId: 'CI-CARD-01', round: 2, briefRevision: 1, draftVersion: 1,
        seatId: 'prop-google', vendor: 'google', modelId: 'gemini-2.5-pro', severity: 'P1',
        summary: 'Missing connection pooling', evidence: 'Burst traffic saturates sockets.', proposedFix: 'Add PgBouncer.',
        citedUrls: [], precheck: { urlsChecked: 0, urlsPassed: 0, pricesParsed: 0, warnings: [] },
        status: 'accepted', createdAt: '2026-12-20T00:05:00.000Z',
      },
      {
        id: 'f2', councilId: 'CI-CARD-01', round: 2, briefRevision: 1, draftVersion: 1,
        seatId: 'prop-openai', vendor: 'openai', modelId: 'gpt-5', severity: 'P2',
        summary: 'Minor wording nit', evidence: 'Style.', proposedFix: 'Tighten prose.',
        citedUrls: [], precheck: { urlsChecked: 0, urlsPassed: 0, pricesParsed: 0, warnings: [] },
        status: 'accepted', createdAt: '2026-12-20T00:06:00.000Z',
      },
    ],
    signOffs: {}, ownerQueue: [], handoffTrace: [], attachments: [], seatCursors: {}, seatMetrics: {},
    evaluations: [], anonMap: {}, nextCursor: 5, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:15:00.000Z',
    ...overrides,
  };
}

describe('M14.2b-1 Shareable Visual Decision Cards', () => {
  it('extractPrimaryRecommendation extracts from Primary Recommendation, preserves decimals/domains, strips markdown, and bounds length', () => {
    const md = '# Brief\n## Primary Recommendation\nShip **Option A v2.5** on `councilit.ai` per [Spec](https://example.com). Keep latency < 1.5s. Add alerts. Drop fourth sentence.\n## Risks\nIgnored.';
    const summary = extractPrimaryRecommendation(md);
    expect(summary).toBe('Ship Option A v2.5 on councilit.ai per Spec. Keep latency < 1.5s. Add alerts.');
    expect(summary).not.toContain('**');
    expect(summary).not.toContain('https://example.com');
    expect(summary).not.toContain('Drop fourth sentence');

    const longSummary = extractPrimaryRecommendation(`## Primary Recommendation\n${'word '.repeat(80)}`);
    expect(longSummary.length).toBeLessThanOrEqual(240);
    expect(longSummary.endsWith('\u2026')).toBe(true);

    expect(extractPrimaryRecommendation('# Title Only\n\nFirst paragraph with **bold** text.\n\nSecond paragraph.')).toBe('First paragraph with bold text.');
  });

  it('buildDecisionCardSvg builds 1200x630 SVG, XML-escapes dynamic strings, hides sealed Round 1 identities, and refuses confidential councils', () => {
    const base = makeCouncil();
    const svg = buildDecisionCardSvg(makeCouncil({
      title: `Rollout <script>alert("x")</script> & 'quotes'`,
      drafts: [{ ...base.drafts[0], markdown: `## Primary Recommendation\nUse <safe> & "quoted" 'values' now.` }],
    }));
    expect(svg).toContain('<svg ');
    expect(svg).toContain('viewBox="0 0 1200 630"');
    expect(svg).toContain('Draft v2 · #abcdef12');
    expect(svg).toContain('1 P0/P1 catch accepted');
    expect(svg).toContain('Anthropic');
    expect(svg).toContain('OpenAI');
    expect(svg).toContain('Google');
    expect(svg).toContain('councilit.ai');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).toContain('&amp;');
    expect(svg).toContain('&quot;');
    expect(svg).toContain('&#39;');

    const blindSvg = buildDecisionCardSvg(makeCouncil({
      status: 'round1_blind',
      drafts: [],
      contributions: [{ ...base.contributions[0], vendor: 'openai', sealed: true, body: 'SECRET_SEALED_BODY' }],
    }));
    expect(blindSvg).toContain('Models Thinking Independently');
    expect(blindSvg).not.toContain('OpenAI');
    expect(blindSvg).not.toContain('Anthropic');
    expect(blindSvg).not.toContain('SECRET_SEALED_BODY');

    const supersededSvg = buildDecisionCardSvg(makeCouncil({ briefRevision: 2 }));
    expect(supersededSvg).toContain('awaiting synthesized recommendation');
    expect(supersededSvg).not.toContain('Draft v2');

    expect(buildDecisionCardSvg(makeCouncil({ dataClass: 'confidential' }))).toBe('');
  });

  it('renders DecisionCardPreview and ShareExportModal controls for non-confidential councils and blocks confidential councils', () => {
    const publicCouncil = makeCouncil();
    const previewHtml = renderToStaticMarkup(React.createElement(DecisionCardPreview, { council: publicCouncil }));
    expect(previewHtml).toContain('Visual Decision Card');
    expect(previewHtml).toContain('Download SVG');
    expect(previewHtml).toContain('Download PNG');
    expect(previewHtml).toContain('Choose Primary Database Engine');

    const modalHtml = renderToStaticMarkup(
      React.createElement(ShareExportModal, {
        open: true, mode: 'share', council: publicCouncil, authHeaders: {}, onCreateNewDocCopy: async () => {}, onClose: () => {},
      }),
    );
    expect(modalHtml).toContain('Visual Decision Card');
    expect(modalHtml).toContain('Download SVG');
    expect(modalHtml).toContain('Download PNG');

    const confidentialCouncil = makeCouncil({ dataClass: 'confidential' });
    expect(renderToStaticMarkup(React.createElement(DecisionCardPreview, { council: confidentialCouncil }))).toBe('');

    const confModalHtml = renderToStaticMarkup(
      React.createElement(ShareExportModal, {
        open: true, mode: 'share', council: confidentialCouncil, authHeaders: {}, onCreateNewDocCopy: async () => {}, onClose: () => {},
      }),
    );
    expect(confModalHtml).toContain('Disabled for Confidential Councils');
    expect(confModalHtml).not.toContain('Visual Decision Card');
    expect(confModalHtml).not.toContain('Download SVG');
  });
});
