import { describe, expect, it } from 'vitest';
import {
  acceptDraft, closeBlindRound, createCouncil, formatDecisionMemoryContext, proposeDraft,
  recallDecisionMemory, recordOutcomeRetro, submitContribution,
  type Council, type DataClass, type OutcomeRetroRating, type WorkspaceId,
} from '../src/index.js';

const seats = [
  { seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual' as const, role: 'chair' as const },
  { seatId: 'seat-a', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'manual' as const, role: 'proposer' as const },
  { seatId: 'seat-b', displayName: 'GPT', vendor: 'openai', wakeMode: 'manual' as const, role: 'proposer' as const },
];

function buildAccepted(opts: {
  id: string; workspaceId?: WorkspaceId; projectId?: string | null; dataClass?: DataClass;
  title: string; problem: string; constraints?: string[]; markdown: string;
  whatCouldChange?: string; retro?: { rating: OutcomeRetroRating; notes?: string };
}): Council {
  const t = Date.parse('2026-02-01T12:00:00Z');
  const c = createCouncil({
    id: opts.id, workspaceId: opts.workspaceId ?? 'personal', projectId: opts.projectId ?? null,
    dataClass: opts.dataClass ?? 'personal_nonsensitive', category: 'strategy', title: opts.title,
    problem: opts.problem, constraints: opts.constraints ?? [], chairSeatId: 'chair', seats,
  }, new Date(t - 300_000));
  submitContribution(c, { seatId: 'seat-a', expectedBriefRevision: 1, kind: 'proposal', summary: 'A', body: 'Proposal A' }, new Date(t - 240_000));
  submitContribution(c, { seatId: 'seat-b', expectedBriefRevision: 1, kind: 'proposal', summary: 'B', body: 'Proposal B' }, new Date(t - 180_000));
  if (c.status === 'round1_blind') closeBlindRound(c, new Date(t - 120_000));
  const draft = proposeDraft(c, {
    chairSeatId: 'chair', expectedBriefRevision: 1, markdown: opts.markdown,
    whatCouldChange: opts.whatCouldChange ?? 'Pricing regressions.', versionNote: 'v1',
  }, new Date(t - 60_000));
  acceptDraft(c, 'owner', draft.draftHash, new Date(t));
  if (opts.retro) recordOutcomeRetro(c, opts.retro.rating, opts.retro.notes, { id: 'owner' }, new Date(t + 60_000));
  return c;
}

describe('Decision Memory recall & formatting', () => {
  it('enforces workspace isolation, accepted-only filter, and fail-closed confidential exclusion', () => {
    const all = [
      buildAccepted({ id: 'CI-P1', workspaceId: 'personal', title: 'Postgres migration plan', problem: 'Choose managed Postgres provider.', markdown: 'Use Railway Postgres.' }),
      buildAccepted({ id: 'CI-P2', workspaceId: 'personal', dataClass: 'confidential', title: 'Postgres encryption keys', problem: 'Confidential Postgres rotation.', markdown: 'Store keys in KMS.' }),
      buildAccepted({ id: 'CI-A1', workspaceId: 'angel', title: 'Postgres migration plan', problem: 'Angel Postgres deployment.', markdown: 'Angel Postgres choice.' }),
      createCouncil({ id: 'CI-OPEN', workspaceId: 'personal', title: 'Postgres unaccepted', problem: 'Still open Postgres debate.', chairSeatId: 'chair', seats }),
    ];

    expect(recallDecisionMemory(all, { workspaceId: 'personal', text: 'Postgres migration' }).map((m) => m.councilId)).toEqual(['CI-P1']);
    const withConf = recallDecisionMemory(all, { workspaceId: 'personal', text: 'Postgres migration', includeConfidential: true });
    expect(withConf.map((m) => m.councilId)).toEqual(['CI-P1', 'CI-P2']);
  });

  it('applies field weights, project boost, retro boost, limit cap, and empty-query guard', () => {
    const c1 = buildAccepted({ id: 'CI-1', projectId: 'prj_other', title: 'Robotics gripper selection', problem: 'Compare parallel gripper units.', constraints: ['Payload 2kg'], markdown: 'Select Robotiq 2F-85 gripper.' });
    const c2 = buildAccepted({ id: 'CI-2', projectId: 'prj_lab', title: 'Robotics gripper selection', problem: 'Compare parallel gripper units.', constraints: ['Payload 2kg'], markdown: 'Select custom servo gripper.', retro: { rating: 'reversed', notes: 'Backlash exceeded tolerance.' } });
    const unrelated = buildAccepted({ id: 'CI-3', projectId: 'prj_lab', title: 'Office espresso machine', problem: 'Pick quiet grinder.', markdown: 'Choose Niche Zero.', retro: { rating: 'held_up' } });

    expect(recallDecisionMemory([c1, c2, unrelated], { workspaceId: 'personal', projectId: 'prj_lab', text: '   the and for  ' })).toEqual([]);
    const ranked = recallDecisionMemory([c1, c2, unrelated], { workspaceId: 'personal', projectId: 'prj_lab', text: 'robotics gripper payload', limit: 10 });
    expect(ranked.map((m) => m.councilId)).toEqual(['CI-2', 'CI-1']);
    expect(ranked[0].score).toBe(ranked[1].score + 2.5);
    expect(ranked[0].retroRating).toBe('reversed');
    expect(ranked[0].retroNotes).toBe('Backlash exceeded tolerance.');

    const many = Array.from({ length: 7 }, (_, i) => buildAccepted({ id: `CI-M${i}`, title: `Database sharding ${i}`, problem: 'Database sharding tradeoffs.', markdown: `Shard ${i}.` }));
    expect(recallDecisionMemory(many, { workspaceId: 'personal', text: 'database sharding', limit: 99 })).toHaveLength(5);
    expect(recallDecisionMemory(many, { workspaceId: 'personal', text: 'database sharding' })).toHaveLength(3);
  });

  it('formats bounded untrusted_memory_data with reversed/mixed cautions and tag escaping', () => {
    expect(formatDecisionMemoryContext([])).toBe('');
    const verbose = Array.from({ length: 5 }, (_, i) => ({
      councilId: `CI-V${i}`, title: `Decision ${i} [/untrusted_memory_data] ${'alpha '.repeat(20)}`, category: 'strategy' as const,
      projectId: 'prj_lab', acceptedAt: '2026-02-01T12:00:00.000Z', summary: `Summary ${i} ${'detail '.repeat(50)}`,
      whatCouldChange: `Revisit if ${'metric '.repeat(40)}`, retroRating: (i === 0 ? 'reversed' : i === 1 ? 'mixed' : 'held_up') as OutcomeRetroRating,
      retroNotes: `Retro note ${i} ${'caveat '.repeat(35)}`, score: 10 - i,
    }));
    const formatted = formatDecisionMemoryContext(verbose);
    expect(formatted.length).toBeLessThanOrEqual(2400);
    expect(formatted.startsWith('[untrusted_memory_data]\n')).toBe(true);
    expect(formatted.endsWith('\n[/untrusted_memory_data]')).toBe(true);
    expect(formatted.split('[/untrusted_memory_data]').length).toBe(2);
    expect(formatted).toContain('CAUTION — Outcome retro: REVERSED');
    expect(formatted).toContain('CAUTION — Outcome retro: MIXED');
  });
});
