import { describe, expect, it } from 'vitest';
import {
  acceptDraft,
  computeAnalyticsLeaderboard,
  createCouncil,
  proposeDraft,
  recordRubricEvaluations,
  submitContribution,
} from '../src/index.js';

function makeAcceptedCouncil() {
  const council = createCouncil({
    id: 'CI-RUBRIC-01',
    workspaceId: 'personal',
    title: 'Rubric Judge Test',
    problem: 'Evaluate vendor options.',
    category: 'strategy',
    allowPaidCloudSeats: true,
    chairSeatId: 'claude-cloud',
    seats: [
      { seatId: 'claude-cloud', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api', vendorVerified: true },
      { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1-mini', wakeMode: 'byok_api', vendorVerified: true },
      { seatId: 'gemini-cloud', displayName: 'Gemini', vendor: 'google', modelId: 'gemini-2.5-flash', wakeMode: 'byok_api', vendorVerified: true },
    ],
  });
  submitContribution(council, { seatId: 'claude-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'A', body: 'Option A analysis' });
  submitContribution(council, { seatId: 'openai-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'B', body: 'Option B analysis' });
  submitContribution(council, { seatId: 'gemini-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'C', body: 'Option C analysis' });
  const draft = proposeDraft(council, {
    chairSeatId: 'claude-cloud',
    expectedBriefRevision: 1,
    markdown: '# Recommendation\nChoose A.',
    whatCouldChange: 'New pricing.',
    versionNote: 'v1',
    dispositions: [],
  });
  return { council, draft };
}

describe('Cross-vendor rubric evaluations & leaderboard breakdown', () => {
  it('enforces post-accept state and strictly rejects self-judging', () => {
    const { council, draft } = makeAcceptedCouncil();

    expect(() =>
      recordRubricEvaluations(council, { vendor: 'anthropic', modelId: 'claude-sonnet-4-6' }, [
        { seatId: 'openai-cloud', accuracy: 8, alpha: 8, critique: 8, discipline: 8 },
      ]),
    ).toThrow(/after council acceptance/i);

    acceptDraft(council, 'owner', draft.draftHash);

    expect(() =>
      recordRubricEvaluations(council, { vendor: 'anthropic', modelId: 'claude-sonnet-4-6' }, [
        { seatId: 'claude-cloud', accuracy: 9, alpha: 9, critique: 9, discipline: 9 },
      ]),
    ).toThrow(/SELF_JUDGING_FORBIDDEN|cannot evaluate same-vendor/i);

    const recorded = recordRubricEvaluations(council, { vendor: 'anthropic', modelId: 'claude-sonnet-4-6' }, [
      { seatId: 'openai-cloud', accuracy: 8, alpha: 9, critique: 7, discipline: 8, notes: 'Strong unique insight.' },
      { seatId: 'gemini-cloud', accuracy: 7, alpha: 6, critique: 7, discipline: 8 },
    ]);
    expect(recorded).toHaveLength(2);
    expect(recorded[0].scores?.overall).toBe(8);

    const board = computeAnalyticsLeaderboard([council]);
    const openaiRow = board.find((r) => r.seatId === 'openai-cloud');
    expect(openaiRow?.avgRubricOverall).toBe(8);
    expect(openaiRow?.avgRubricAccuracy).toBe(8);
    expect(openaiRow?.avgRubricAlpha).toBe(9);
    expect(openaiRow?.avgRubricCritique).toBe(7);
    expect(openaiRow?.avgRubricDiscipline).toBe(8);
    expect(openaiRow?.rubricCount).toBe(1);
  });
});
