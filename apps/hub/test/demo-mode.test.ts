import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Council, DecisionRoiSummary, LeaderboardRow } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';

describe('Milestone 8B: Public Read-Only /demo Showcase Mode', () => {
  let hub: HubInstance;
  let baseUrl: string;

  beforeAll(async () => {
    hub = createHubApp({ ownerAdminKey: 'owner-secret', publicBaseUrl: 'http://localhost' });
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await hub.close();
  });

  it('serves 3 curated zero-PII showcase councils, design prototype, rubric leaderboard, and ROI without authentication', async () => {
    const res = await fetch(`${baseUrl}/api/demo/councils`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('public');

    const body = (await res.json()) as {
      councils: Council[];
      leaderboard: LeaderboardRow[];
      roiSummary: DecisionRoiSummary;
    };
    expect(body.councils).toHaveLength(3);
    expect(body.councils.map((c) => c.id)).toEqual(['CI-DEMO-ARCH', 'CI-DEMO-DESIGN', 'CI-DEMO-GPU']);

    // Architecture council includes accepted P1 disposition, cross-vendor rubric scores, and held_up retro
    const arch = body.councils[0];
    expect(arch.status).toBe('accepted');
    expect(arch.findings.some((f) => f.severity === 'P1' && f.status === 'accepted')).toBe(true);
    expect(arch.evaluations.filter((e) => e.evaluatorType === 'cross_vendor_rubric')).toHaveLength(3);
    expect(arch.outcomeRetro?.rating).toBe('held_up');

    // Design council includes sandboxed HTML prototype
    const design = body.councils[1];
    expect(design.category).toBe('ui_design');
    expect(design.drafts[0]?.artifactHtml).toContain('<!doctype html>');

    // Leaderboard surfaces per-dimension rubric breakdown and ROI summary
    expect(body.leaderboard.length).toBeGreaterThanOrEqual(3);
    expect(body.leaderboard.some((r) => r.avgRubricOverall !== null && (r.rubricCount ?? 0) > 0)).toBe(true);
    expect(body.roiSummary.totalCouncils).toBe(3);
    expect(body.roiSummary.p0p1RevisionLiftCount).toBe(1);

    // Zero personal emails or real API keys
    const raw = JSON.stringify(body);
    expect(raw).not.toMatch(/sk-ant-|AIzaSy|@gmail\.com/i);
  });
});
