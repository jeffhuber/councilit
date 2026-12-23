import {
  acceptDraft,
  computeAnalyticsLeaderboard,
  computeDecisionRoiSummary,
  createCouncil,
  proposeDraft,
  recordBlindVote,
  recordOutcomeRetro,
  recordRubricEvaluations,
  recordSeatCost,
  submitContribution,
  type Council,
  type DecisionRoiSummary,
  type LeaderboardRow,
} from '@councilit/shared';

export interface DemoShowcasePayload {
  councils: Council[];
  leaderboard: LeaderboardRow[];
  roiSummary: DecisionRoiSummary;
}

const DEMO_DESIGN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{margin:0;font-family:Georgia,serif;background:#faf8f5;color:#1c1917;padding:36px 24px}
.wrap{max-width:820px;margin:0 auto}
.kicker{font:600 11px/1 system-ui,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:#b45309;margin-bottom:8px}
h1{font-size:32px;font-weight:500;margin:0 0 8px}
.sub{font:400 15px/1.5 system-ui,sans-serif;color:#57534e;margin:0 0 28px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px}
.card{background:#fff;border:1px solid #e7e5e4;border-radius:12px;padding:22px;font-family:system-ui,sans-serif}
.card.featured{border:2px solid #b45309;box-shadow:0 8px 24px rgba(180,83,9,.08)}
.tier{font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:#78716c}
.price{font:500 30px/1.2 Georgia,serif;margin:10px 0 4px}
.meta{font-size:12px;color:#78716c;margin-bottom:14px}
ul{list-style:none;padding:0;margin:0 0 18px;font-size:13px;line-height:1.8;color:#44403c}
.cta{display:block;text-align:center;padding:10px 14px;border-radius:8px;font-weight:600;font-size:13px;text-decoration:none;border:1px solid #d6d3d1;color:#1c1917}
.featured .cta{background:#1c1917;color:#faf8f5;border-color:#1c1917}
</style></head><body><div class="wrap"><div class="kicker">Sovereign Pricing · Zero Silent Spillover</div><h1>Pay only for the models you choose</h1><p class="sub">Self-host free forever under MIT, bring a single gateway key, or run 100% offline with local Ollama.</p><div class="grid"><div class="card"><div class="tier">Self-Hosted OSS</div><div class="price">$0</div><div class="meta">MIT License · Local Ollama or BYOK</div><ul><li>✓ Unlimited blind multi-vendor councils</li><li>✓ Streamable HTTP MCP + OAuth 2.1</li><li>✓ Hard per-council spend caps</li></ul><a class="cta" href="#oss">Deploy on Railway</a></div><div class="card featured"><div class="tier">Studio Team</div><div class="price">$29/mo</div><div class="meta">Managed Hub + Shared Workspaces</div><ul><li>✓ Multiplayer Blind Votes &amp; Ledgers</li><li>✓ Scanned-PDF &amp; Video evidence intake</li><li>✓ Async Cross-Vendor Rubric Judge</li></ul><a class="cta" href="#team">Start 14-Day Trial</a></div><div class="card"><div class="tier">Enterprise Air-Gap</div><div class="price">Custom</div><div class="meta">VPC + SSO + Zero Cloud Egress</div><ul><li>✓ Private Postgres &amp; SAML SSO</li><li>✓ Local vLLM / Ollama Chair fleet</li><li>✓ Audit export &amp; SLA</li></ul><a class="cta" href="#ent">Talk to Engineering</a></div></div></div></body></html>`;

const DEMO_SEATS = [
  { seatId: 'claude-cloud', displayName: 'Claude', vendor: 'anthropic', modelId: 'claude-sonnet-4-6', wakeMode: 'byok_api' as const, vendorVerified: true },
  { seatId: 'openai-cloud', displayName: 'OpenAI', vendor: 'openai', modelId: 'gpt-4.1-mini', wakeMode: 'byok_api' as const, vendorVerified: true },
  { seatId: 'gemini-cloud', displayName: 'Gemini', vendor: 'google', modelId: 'gemini-2.5-flash', wakeMode: 'byok_api' as const, vendorVerified: true },
];

function buildDemoCouncils(): Council[] {
  const t0 = new Date('2026-12-20T16:00:00.000Z');
  const plus = (sec: number) => new Date(t0.getTime() + sec * 1000);

  // 1. Thorough Architecture Council with Round-2 P1 Solo-Catch + Cross-Vendor Rubric + Held-Up Retro
  const arch = createCouncil({
    id: 'CI-DEMO-ARCH',
    workspaceId: 'personal',
    title: 'Choose Storage Engine for Local-First Synced App',
    problem: 'Select the primary persistence & sync architecture for a desktop/mobile local-first note app supporting 50k notes, offline full-text search, and multi-device sync.',
    constraints: ['Offline reads/writes < 15ms p95', 'Zero vendor lock-in', 'Monthly infra < $50 for 1,000 active users'],
    evaluationCriteria: ['Offline reliability', 'Conflict resolution clarity', 'Operational simplicity'],
    category: 'strategy',
    deliberationDepth: 'thorough',
    allowPaidCloudSeats: true,
    budgetCapUsd: 2.0,
    chairSeatId: 'claude-cloud',
    seats: DEMO_SEATS,
  }, t0);
  submitContribution(arch, { seatId: 'claude-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'SQLite + CRDT oplog over Postgres sync hub', body: 'Use embedded SQLite (WAL + FTS5) on clients paired with a thin Postgres append-only sync log. Delivers sub-5ms local queries and clean deterministic merge.' }, plus(9));
  submitContribution(arch, { seatId: 'openai-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'SQLite WAL + hybrid LWW/Yjs per-field CRDT', body: 'Embed SQLite with FTS5 for search; separate metadata (LWW) from rich note bodies (Yjs CRDT) so offline concurrent edits never silently clobber paragraphs.' }, plus(11));
  submitContribution(arch, { seatId: 'gemini-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'Embedded SQLite + ElectricSQL or PowerSync', body: 'SQLite locally with Postgres logical replication sync avoids bespoke sync server bugs while staying under $35/mo on managed Postgres.' }, plus(13));
  const d1 = proposeDraft(arch, {
    chairSeatId: 'claude-cloud',
    expectedBriefRevision: 1,
    markdown: '## Primary Recommendation\nUse **embedded SQLite (WAL + FTS5)** on clients with a **Postgres append-only change log**.\n\n## Runner-Up\nManaged sync layer (PowerSync / ElectricSQL) over Postgres.',
    whatCouldChange: 'Need for real-time collaborative cursor editing within a single note.',
    versionNote: 'Initial synthesis v1',
    dispositions: [],
    openCritiqueRound: true,
    chairVendorVerified: true,
  }, plus(24));
  const crit = submitContribution(arch, {
    seatId: 'openai-cloud',
    expectedBriefRevision: 1,
    expectedDraftHash: d1.draftHash,
    kind: 'critique',
    summary: 'P1: Whole-note LWW risks silent paragraph loss on offline dual-device edits',
    body: 'Draft v1 recommends an append-only sync log without specifying merge granularity. Whole-note LWW silently drops edits when a user edits the same note on laptop and phone offline.',
    findings: [{ severity: 'P1', summary: 'Whole-note LWW silently drops concurrent offline edits', evidence: 'Single-row overwrite discards one device branch when offline edits collide.', proposedFix: 'Store note body updates as Yjs/Automerge CRDT deltas while keeping metadata LWW.', citedUrls: [] }],
  }, plus(35));
  submitContribution(arch, { seatId: 'gemini-cloud', expectedBriefRevision: 1, expectedDraftHash: d1.draftHash, kind: 'sign_off', summary: 'Endorse SQLite+Postgres with CRDT body fix', body: 'Agree with OpenAI P1 on CRDT body merges; cost and latency targets hold.' }, plus(38));
  const p1Id = crit.contribution.findings[0].id;
  const d2 = proposeDraft(arch, {
    chairSeatId: 'claude-cloud',
    expectedBriefRevision: 1,
    expectedDraftHash: d1.draftHash,
    markdown: '## Primary Recommendation\nUse **embedded SQLite (WAL + FTS5)** on clients paired with a **Postgres append-only sync hub**, storing **metadata as LWW** and **note bodies as Yjs CRDT deltas**.\n\n## Comparison Matrix\n| Option | Offline p95 | Conflict Safety | Monthly Cost (1k users) |\n| :--- | :--- | :--- | :--- |\n| **SQLite + Yjs + Postgres** | **< 4ms** | **Field + paragraph safe** | **~$28/mo** |\n| PowerSync + Postgres | < 6ms | Row-level LWW | ~$49/mo |\n| Cloud-only Postgres | N/A (online) | Strong | ~$35/mo |\n\n## Runner-Up\nPowerSync over Postgres if you only need single-device editing and want zero custom sync code.\n\n## What Could Change the Decision\nStrict regulatory requirements for multi-region data residency.',
    whatCouldChange: 'Multi-region residency rules or team-scale real-time multiplayer presence.',
    versionNote: 'v2: accepted P1 CRDT body merge fix',
    dispositions: [{ findingId: p1Id, decision: 'accepted', reason: 'Adopted Yjs CRDT deltas for note bodies to prevent offline dual-device data loss.' }],
    gateOutcomeHint: 'ready_to_accept',
    chairVendorVerified: true,
  }, plus(52));
  recordSeatCost(arch, 'claude-cloud', 0.042);
  recordSeatCost(arch, 'openai-cloud', 0.021);
  recordSeatCost(arch, 'gemini-cloud', 0.018);
  recordBlindVote(arch, 'openai-cloud', 'Caught the offline CRDT merge gap early.', plus(60), { id: 'demo-owner', name: 'Demo Reviewer' });
  acceptDraft(arch, 'demo-owner', d2.draftHash, plus(65), { actorName: 'Demo Reviewer' });
  recordRubricEvaluations(arch, { vendor: 'anthropic', modelId: 'claude-sonnet-4-6' }, [
    { seatId: 'openai-cloud', accuracy: 9.2, alpha: 9.5, critique: 9.4, discipline: 8.8, notes: 'Solo-caught the decisive P1 offline conflict bug with a concrete CRDT fix.' },
    { seatId: 'gemini-cloud', accuracy: 8.4, alpha: 8.0, critique: 8.2, discipline: 8.6, notes: 'Surfaced strong managed-sync runner-up with realistic cost bounds.' },
  ], plus(75));
  recordRubricEvaluations(arch, { vendor: 'openai', modelId: 'gpt-4.1-mini' }, [
    { seatId: 'claude-cloud', accuracy: 9.0, alpha: 8.4, critique: 8.8, discipline: 9.2, notes: 'Clean anti-whitewashing synthesis cleanly incorporating the P1 CRDT disposition.' },
  ], plus(78));
  recordOutcomeRetro(arch, 'held_up', 'Shipped SQLite + Yjs sync in 2 weeks; p95 local search is 2.8ms.', { id: 'demo-owner', name: 'Demo Reviewer' }, plus(86400));

  // 2. UI/UX Design Council with Interactive Sandboxed Prototype
  const design = createCouncil({
    id: 'CI-DEMO-DESIGN',
    workspaceId: 'personal',
    title: 'Editorial Pricing Page Redesign',
    problem: 'Design a calm, high-trust 3-tier pricing layout highlighting MIT self-hosting ($0), Studio Team ($29/mo), and Enterprise Air-Gap.',
    constraints: ['Warm alabaster palette, zero hype badges', 'Zero external scripts or CDNs'],
    category: 'ui_design',
    deliberationDepth: 'quick',
    allowPaidCloudSeats: true,
    budgetCapUsd: 2.0,
    chairSeatId: 'claude-cloud',
    seats: DEMO_SEATS,
  }, plus(3600));
  submitContribution(design, { seatId: 'claude-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'Warm editorial 3-card comparison with restrained terracotta highlight', body: 'Uses Newsreader/Georgia serif headings with clean 3-column grid emphasizing $0 self-hosting transparency.', artifactHtml: DEMO_DESIGN_HTML }, plus(3614));
  submitContribution(design, { seatId: 'openai-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'Minimalist Swiss typographic table with inline FAQ', body: 'Focuses on scannable feature matrix and high contrast ink hierarchy.', artifactHtml: DEMO_DESIGN_HTML }, plus(3617));
  submitContribution(design, { seatId: 'gemini-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'Compact self-host-first card triad', body: 'Highlights Railway 1-click deploy alongside Studio Team.', artifactHtml: DEMO_DESIGN_HTML }, plus(3619));
  const dd1 = proposeDraft(design, {
    chairSeatId: 'claude-cloud',
    expectedBriefRevision: 1,
    markdown: '## Design Direction\nCalm editorial alabaster canvas (`#faf8f5`) with a single restrained `#b45309` border accent on the recommended Studio Team tier and explicit `$0` MIT Self-Hosted transparency.\n\n## Why This Converged\nAll three vendors independently avoided dark neon gradients and feature-bloat tables in favor of clear 3-bullet cards.',
    artifactHtml: DEMO_DESIGN_HTML,
    whatCouldChange: 'Adding annual vs. monthly billing toggle.',
    versionNote: 'v1 editorial pricing prototype',
    dispositions: [],
    gateOutcomeHint: 'ready_to_accept',
    chairVendorVerified: true,
  }, plus(3634));
  recordSeatCost(design, 'claude-cloud', 0.036);
  recordSeatCost(design, 'openai-cloud', 0.019);
  recordSeatCost(design, 'gemini-cloud', 0.016);
  recordBlindVote(design, 'claude-cloud', 'Cleanest visual hierarchy and zero visual noise.', plus(3650), { id: 'demo-owner', name: 'Demo Reviewer' });
  acceptDraft(design, 'demo-owner', dd1.draftHash, plus(3660), { actorName: 'Demo Reviewer' });
  recordRubricEvaluations(design, { vendor: 'openai', modelId: 'gpt-4.1-mini' }, [
    { seatId: 'claude-cloud', accuracy: 8.8, alpha: 8.9, critique: 7.5, discipline: 9.4, notes: 'Crisp, constraint-faithful editorial prototype with zero external dependencies.' },
  ], plus(3680));

  // 3. Non-Winner Trade-Off Council (needs_preference)
  const gpu = createCouncil({
    id: 'CI-DEMO-GPU',
    workspaceId: 'personal',
    title: 'On-Demand GPU Hosting for Nightly Eval Sweeps',
    problem: 'Pick a GPU provider for 2 hours/night of L40S / A100 eval runs without committing to a 1-year reserved instance.',
    constraints: ['Spot/on-demand billing only', 'Container cold start < 90s'],
    category: 'hardware',
    deliberationDepth: 'quick',
    allowPaidCloudSeats: true,
    budgetCapUsd: 2.0,
    chairSeatId: 'claude-cloud',
    seats: DEMO_SEATS,
  }, plus(7200));
  submitContribution(gpu, { seatId: 'claude-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'Modal L40S serverless for sub-15s cold starts', body: 'Modal minimizes ops overhead and cold-start latency at a ~15% per-hour premium.' }, plus(7210));
  submitContribution(gpu, { seatId: 'openai-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'RunPod Secure Cloud for lowest hourly rate', body: 'RunPod cuts hourly GPU spend by ~25% when nightly batch duration is predictable.' }, plus(7212));
  submitContribution(gpu, { seatId: 'gemini-cloud', expectedBriefRevision: 1, kind: 'proposal', summary: 'Modal for dev speed vs. RunPod for unit economics', body: 'Irreducible owner preference between zero-ops serverless and raw hourly cost.' }, plus(7214));
  proposeDraft(gpu, {
    chairSeatId: 'claude-cloud',
    expectedBriefRevision: 1,
    markdown: '## Owner Trade-Off Required (`needs_preference`)\n* **Option A — Modal (Serverless L40S):** ~12s cold starts, zero cluster ops, ~$115/mo.\n* **Option B — RunPod (On-Demand L40S):** ~45s startup, lowest raw compute, ~$84/mo.\n\n**Question for Owner:** Is saving ~$31/mo worth managing a container template and slightly slower cold starts?',
    whatCouldChange: 'Scaling eval sweeps beyond 6 hours/night.',
    versionNote: 'v1 surfaced irreducible cost vs. ops trade-off',
    dispositions: [],
    gateOutcomeHint: 'needs_preference',
    chairVendorVerified: true,
  }, plus(7228));
  recordSeatCost(gpu, 'claude-cloud', 0.022);
  recordSeatCost(gpu, 'openai-cloud', 0.011);
  recordSeatCost(gpu, 'gemini-cloud', 0.009);

  return [arch, design, gpu];
}

let cachedPayload: DemoShowcasePayload | null = null;

export function getDemoShowcasePayload(): DemoShowcasePayload {
  if (!cachedPayload) {
    const councils = buildDemoCouncils();
    cachedPayload = {
      councils,
      leaderboard: computeAnalyticsLeaderboard(councils),
      roiSummary: computeDecisionRoiSummary(councils),
    };
  }
  return cachedPayload;
}
