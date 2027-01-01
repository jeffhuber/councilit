# Bring Your Own Orchestrator (BYOO): Architecture, Incident Analysis & Roadmap

* **Status:** Implemented (Milestone 10 — M10.1–M10.4 shipped in PRs #25–#37; ready for rapid live BYOO verification alongside Milestone 11 zero-config onboarding; reconciled against [docs/architecture.md](architecture.md) and [docs/SECURITY.md](SECURITY.md))
* **Origin:** Live 4-vendor dogfooding incident (`CI-308110`: T3 Code orchestrator + Claude/Codex/Gemini/Grok + Devin Chair) and owner vendor-independence direction
* **Guiding Principle:** The council belongs to the user, not the agent or conversation that started it. Orchestrators, Chairs, participants, and execution environments are interchangeable; protocol enforcement, provenance, and decision history persist in the Hub.

---

## 1. Forensic Root Cause of Incident `CI-308110` (Read-Only Investigation)

Live council `CI-308110` is preserved untouched as a regression reference. Investigation used strictly read-only Hub state inspection, Devin session events (`7ad862b636434ba881fa3d395f403437`), and read-only `council_inbox` verification (zero mutations, zero credentials exposed).

### Verified Facts
1. **Hardcoded `manual` + Devin defaults on `council_start`:** Created `2026-12-31T10:00:58Z` (`workspaceId: personal`, `chairSeatId: devin-council-bot`, `quorumCount: 2`, `allowPaidCloudSeats: false`) with three `manual` proposer seats (`claude`, `chatgpt`, `antigravity`).
2. **External relay isolated cleanly (zero quorum spoofing):** At `10:03:46Z`, T3 submitted `ctr_984760dd` (`proposal`). Because its OAuth token (`tok_3dd8e24d`) lacked `council:vendor_verified` and collided with seated `chatgpt`, `apps/hub/src/mcp.ts` isolated it as `oauth_alias:tok_3dd8e24d` (`vendor: custom`, `vendorVerified: false`, `0` verified vendors) and rightly rejected `council_propose_draft` with `VENDOR_MISMATCH`.
3. **Webhook delivery succeeded (`HTTP 200`), but Chair token was locked to an older pilot room:** At `10:04:14Z`, Blind Round 1 unsealed, Chair assignment `asgn_3fdf28a8` (`synthesizing`, lease `10:19:14Z`) was created, and `devin_webhook: HTTP 200` delivered (`tr_227bfb59`). Six seconds later (`10:04:20Z`), Devin called `council_read` on `CI-308110` and was refused by `checkRoomScope` (`FORBIDDEN_ROOM`). Read-only `council_inbox` with `SEAT_TOKEN_DEVIN_COUNCIL_BOT` returned **only 1 council: `CI-PILOT-SUV`**, proving the live Devin token is a legacy Milestone 0 room-scoped token (`councilId = "CI-PILOT-SUV"`) issued before `POST /api/councils/:id/tokens` began issuing workspace-scoped Chair tokens (`councilId = null` when `council:chair` is granted).
4. **Lease expiry degraded the council with no non-destructive recovery path:** At `10:19:24Z`, `asgn_3fdf28a8` expired (`tr_beb392aa`), transitioning `CI-308110` to `status: degraded` with `draftsCount: 0`. T3 posted a final external summary (`ctr_cccb6c9f`, `kind: answer`, `10:49:08Z`), which the Hub stored under `oauth_alias:tok_3dd8e24d` without triggering synthesis. At the time of the incident, only `council_steer` could re-wake a degraded Chair—which incremented `briefRevision` and staled valid Round 1 work (subsequently resolved by `council_recover` and `POST /api/councils/:id/recover` in M10.3a).

### Hypotheses / Unverified Items
* Exact executed model behind Grok Build during T3's external delegation was not independently attested to the Hub.
* Whether Devin's MCP connector secret ref (`council-it-aa75`) points to the exact same value as `MCP_COUNCIL_IT_KEY` was inferred by Devin in session logs and not verified directly (secrets were not inspected).

---

## 2. Implementation Assessment vs. BYOO & Four Incident Requirements

### Already Implemented (Reuse Directly)
* **Deterministic Protocol Keeper (`packages/shared/src/protocol.ts`):** Blind Round 1 sealing, distinct-vendor quorum, anonymized P0/P1/P2 critique, `Quorate` anti-whitewashing merge rules, CAS `briefRevision`, `draftHash`-bound `Accept` (`text_only_no_external_action`), and hard spend caps.
* **Disconnect-Resilient Execution (`apps/hub/src/cloud-seats.ts`, `runner-ws.ts`, `wakes.ts`):** Hub executes `byok_api` + `hub-chair`, paired outbound `push_runner` CLIs, and loopback Ollama (including local Chair) asynchronously after client disconnect.
* **Workspace-Scoped Chair Auth (`apps/hub/src/server.ts`, `mcp.ts` `checkRoomScope`):** `POST /api/councils/:id/tokens` with `council:chair` already mints `councilId: null` tokens restricted by `checkRoomScope` strictly to councils in that workspace where `council.chairSeatId === auth.seatId` (zero owner privileges, zero unrelated council access).
* **M10.1 Discovery & Canonical Links (PRs #26 & #28):** Canonical `https://<root>/?council=...` URLs, `mcp.<root>` browser/`/auth/google/start` bounce, read-only `council_capabilities`, and MCP `council_start` `enableWebGrounding` / `includeDecisionMemory` / `acknowledgment_hash`.

### Four Incident Requirements (All Implemented in M10.2a–M10.3b, PRs #30–#35)
1. **Req 1 — Orchestrator-to-Chair Handoff (Implemented in PR #33):** Added MCP `council_handoff` and durable `HandoffRecord` (`received -> assigned -> read -> acted_on`) with `idempotency_key` + `payloadHash` conflict detection and `untrusted_peer_data` delivery to external, Built-in Hub, and Local Runner Chairs.
2. **Req 2 — Auth Preflight & Non-Destructive Recovery (Implemented in PRs #30 & #32):** Added `store.getChairTokenReadiness` preflight in `council_capabilities` and `council_start` (`chairReadiness`), structured `blockerCode` diagnostics (`diagnoseCouncilBlocker`), and non-destructive `council_recover` + admin REST `POST /api/councils/:id/recover` (refreshing expired Chair leases or swapping Chairs without mutating `briefRevision`).
3. **Req 3 — External Deliberation Import & Provenance (Implemented in PR #31):** Extended `council_post` with explicit non-quorum `provenance`, `external_metadata`, atomic `external_entries[]` batch import with SHA-256 `acknowledgment_hash` PII screening, non-state `assuranceLevel` metadata (`getAssuranceSummary` / `computeAssuranceLevel`), actionable `VENDOR_MISMATCH` remediation, and War Room/readout badges.
4. **Req 4 — Completion Contract, Portable Inbox & Stall UX (Implemented in PRs #30, #34 & #35):** Replaced Devin+`manual` defaults on `council_start` with vendor-neutral `panel: 'auto'` / `chair: 'auto'`, enriched `council_inbox` and `council_read` with deterministic `completion`/`continuitySummary`/`decisionRef`, added `expected_brief_revision` CAS on `council_steer` and `idempotency_key` on `council_start`, exposed `diagnostics` on `GET /api/councils/:id`, and shipped the actionable War Room Chair/quorum banner with 1-click recovery buttons.

---

## 3. Simplest Viable Architecture & Minimal MCP Surface

### Five Separated Roles
| Role | Responsibility | Security Boundary |
| :--- | :--- | :--- |
| **Owner** | Objectives, workspace ACLs, paid-cloud opt-in, final `Accept` | Only actor who approves text (`draftHash`-bound, zero external actions). |
| **Orchestrator** | Starts, monitors, imports external context, hands off, steers | Interchangeable; advisory label only; never required to be Chair. |
| **Chair** | Canonical synthesis, P0/P1 dispositions, anti-whitewashing | Single-writer per draft; independently authenticated (`hub-chair`, runner `council:chair`, or workspace Chair token). |
| **Participant** | Independent Blind R1 proposals & anonymized critiques | Server-attributed identity; only verified seats satisfy verified quorum. |
| **Executor** | Separately authorized downstream work (e.g., Code Mower) | External; consumes read-only `decisionRef` only. Never required. |

### Minimal MCP Tool Surface (15 Live Tools — Shipped)
Avoid tool proliferation (`council_import`, `council_status`, `council_result`, `council_preflight` are cleanly subsumed by existing tools):
* **`council_capabilities`:** Reports workspace Chair credential readiness (`chairTokenHealth: { [seatId]: 'workspace_chair_active' | 'room_scoped_chair_active' | 'room_scoped_other_only' | 'vendor_unverified_only' | 'missing' }`) alongside runner CLIs, Ollama families, hosted providers, and webhooks without exposing token secrets.
* **`council_start`:** Supports `panel: 'auto' | 'runner_cli' | 'hosted_cloud' | 'offline_ollama' | 'manual'`, `chair: 'auto' | 'hub-chair' | 'runner_cli' | 'ollama' | '<seatId>'`, serialized `idempotency_key`, and advisory `orchestrator` metadata. `panel: 'auto'` resolves `runner_cli` -> `offline_ollama` (runner online & >= 2 distinct local families) -> `hosted_cloud` **only** if `allowPaidCloudSeats: true` -> `manual` fail-closed. Returns initial `chairReadiness` preflight status before dispatch.
* **`council_post` (External Deliberation Import):** Accepts optional `provenance: 'relayed_by_orchestrator' | 'unverified_direct'`, `external_metadata`, atomic owner-only `external_entries[]` (`kind`, `summary`, `body`, `findings?`, `external_metadata?`), and fail-closed SHA-256 `acknowledgment_hash` PII screening. Enforces four provenance tiers (`verified_vendor`, future `execution_receipt`, `relayed_by_orchestrator`, `unverified_direct`): only `verified_vendor` counts toward verified quorum or verified Chair; imported critiques remain visible and subject to `Quorate` dispositions.
* **`council_handoff`:** Owner/orchestrator-to-Chair transfer (`council_id`, `expected_brief_revision`, `idempotency_key`, `preliminary_synthesis`, `disagreements[]?`, `external_critiques[]?`, `recommended_next_action?`, `source_orchestrator?`, `acknowledgment_hash?`). Persists a `HandoffRecord` (`received -> assigned -> read -> acted_on`), wakes the authenticated Chair, and returns `{ handoff, deduplicated, chairSeatId, chairReadiness, wakes }` without impersonating the Chair or bumping `briefRevision`.
* **`council_recover` (and admin REST `POST /api/councils/:id/recover`):** Owner/admin recovery (`council_id`, `action: 'retry_assignment' | 'reassign_chair'`, `chair?`, `expected_brief_revision?`, `allow_paid_cloud_seats?`, `budget_cap_usd?`; REST accepts camelCase equivalents). Refreshes expired/stalled Chair leases or swaps to another dedicated Chair (`hub-chair`, `runner_cli`, `ollama`, etc.) while preserving `briefRevision`, prior contributions, and duplicate-execution fencing.
* **`council_read`, `council_inbox` & `GET /api/councils/:id` (Completion, Diagnostics & Portable Inbox):** `council_read` returns `{ ...view, completion, continuitySummary }`, `GET /api/councils/:id` returns `{ council, runnerOnline, diagnostics }`, and `council_inbox(include_archived?, needs_attention_only?)` returns flat per-council fields (`warRoomUrl`, `archived`, `needsOwnerAction`, `openOwnerQuestions`, `latestDraftHash`, `assuranceLevel`, `blockerCode`, `blockerDetail`, `recommendedNextAction`, `decisionRef`). `CouncilCompletionContract` includes `councilId`, `briefRevision`, `phase`, `chairSeatId`, `blockerCode`, `blockerDetail`, `blockerRemediation?`, `assuranceLevel`, `verifiedVendorCount`, `unverifiedContributionCount`, `relayedContributionCount`, `quorumMet`, `latestDraftHash`, `openBlockingFindingsCount`, `openOwnerQuestionsCount`, `handoffCount`, `terminal`, `recommendedNextAction`, `warRoomUrl`, and `decisionRef`.
  * **Blocker codes:** `NONE`, `AUTH_REQUIRED`, `TOKEN_ROOM_MISMATCH`, `SEAT_NOT_GRANTED`, `CHAIR_SCOPE_MISSING`, `VENDOR_ATTESTATION_REQUIRED`, `ASSIGNMENT_EXPIRED`, `WAKE_UNACKNOWLEDGED`, `RUNNER_OFFLINE`, `PROVIDER_UNAVAILABLE`.
  * **Assurance level (metadata only—zero extra state-machine states):** `verified_council` | `hybrid_council` | `externally_deliberated_chair_reviewed` | `advisory_insufficient_quorum`.
* **`council_steer`:** Optional `expected_brief_revision` CAS guard returning `STALE_BRIEF_REVISION` on concurrent orchestrator edits.

### Persistent Authenticated Chair Configuration
* **Recommended Model (Live in Hub):** One revocable workspace-scoped Chair token per workspace (`councilId: null`, `scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified']`), which `checkRoomScope` confines strictly to councils in that workspace where `council.chairSeatId === auth.seatId` (no owner privileges, no non-chaired room access, no cross-workspace access). Compare with ephemeral per-turn tokens (used by paired runners over WSS): persistent workspace Chair tokens fit outbound-webhook external bots like Devin where the Hub cannot push secrets over a local WSS tunnel.

### Actionable War Room Stall UX (Shipped in PR #35)
`DecisionCanvas` displays a contextual Chair / Quorum diagnostic banner driven by `GET /api/councils/:id` `diagnostics` (`blockerCode`, `blockerDetail`, `blockerRemediation`, `assuranceLevel`, relayed/handoff counts) whenever a council is degraded or blocked, offering admin-only 1-click **Retry Chair Assignment** and **Switch to Built-in Hub Chair** recovery actions (with explicit spend-cap confirmation).

---

## 4. Agent Compatibility Matrix

Legend: **Verified** (tested live / CI), **Documented** (wired or vendor-documented, pending live BYOO run), **Planned**.

| Harness | MCP Auth | Initiate (`council_start`) | Verified Participation | Chair Capability | Event Wake | Poll Fallback | Background Autonomy | Handoff & Artifacts |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Grok Bot** | Documented (Bearer) | Documented | Documented (seat token) | Documented | Documented (`GROK_WEBHOOK_URL`) | Documented (Routines) | Documented | Documented |
| **Claude Duet** | Verified (OAuth DCR) | Verified | Verified (`council:vendor_verified`) | Documented | Planned | Documented | Planned | Verified |
| **ChatGPT Dot** | Verified (OAuth DCR) | Verified | Verified (`council:vendor_verified`) | Documented | Documented (`SEP-3415`) | Verified (`council_wait`) | Documented | Verified |
| **Meta Muse** | Planned | Planned | Documented (Email) | Planned | Planned | Documented | Planned | Planned |
| **Gemini / Tasks** | Documented (OAuth DCR) | Documented | Documented | Documented | Documented (Email) | Documented (Skill) | Documented | Documented |
| **Antigravity** | Verified (OAuth/Bearer/CLI) | Verified | Verified (Runner `agy -p`) | Verified (Runner Chair) | Verified (Runner WSS) | Verified (`council_wait`) | Verified (Runner) | Verified |
| **Devin** | Verified (Bearer; rotate to workspace Chair) | Verified | Verified (Seat token) | Verified (with workspace `council:chair`) | Verified (`DEVIN_WEBHOOK_URL`) | Verified (`council_wait`) | Verified | Verified |
| **Codex** | Verified (Runner/MCP) | Verified | Verified (Runner token) | Verified (Runner Chair) | Verified (Runner WSS) | Verified (`council_wait`) | Verified (Runner) | Verified |
| **Claude Code** | Verified (Runner/MCP) | Verified | Verified (Runner token) | Verified (Runner Chair) | Verified (Runner WSS) | Verified (`council_wait`) | Verified (Runner) | Verified |
| **T3 Code** | Verified (`CI-308110`) | Verified (`CI-308110`) | Relayed unless per-vendor attested | Via `council_handoff` / Hub Chair | Planned | Verified (`council_wait`) | Via Hub Auto Panel | Verified (`CI-308110`) |

---

## 5. Implementation Status (Shipped in Independently Reviewable PRs)

* **M10.1 (Completed — PRs #26 & #28):** Canonical War Room URLs, `mcp.<root>` browser & Google Sign-In bounce, `council_capabilities`, and MCP `council_start` `enableWebGrounding`/`includeDecisionMemory`/`acknowledgment_hash`.
* **M10.2a (Completed — PR #30):** Vendor-neutral `panel: 'auto'` / `chair: 'auto'` defaults (strict `runner_cli -> offline_ollama -> hosted_cloud [opt-in only] -> manual`), `store.getChairTokenReadiness` preflight exposed in `council_capabilities` and `council_start` (`chairReadiness`), and `apps/hub/src/byoo.ts`.
* **M10.2b (Completed — PR #31):** `council_post` explicit non-quorum `provenance: 'relayed_by_orchestrator'`, `external_metadata`, atomic `external_entries[]` batch import with SHA-256 `acknowledgment_hash` PII screening, `computeAssuranceLevel` / `getAssuranceSummary`, actionable `VENDOR_MISMATCH` remediation, and War Room/readout provenance badges.
* **M10.3a (Completed — PRs #32 & #33):** Non-destructive `recoverChairAssignment`, MCP `council_recover` + admin-only REST `POST /api/councils/:id/recover` (`retry_assignment` / `reassign_chair` without bumping `briefRevision`), and idempotent `council_handoff` (`HandoffRecord`, `assigned -> read -> acted_on` lifecycle, Hub & Runner Chair prompt delivery).
* **M10.3b (Completed — PRs #34 & #35):** Portable `council_inbox` (`include_archived`, `needs_attention_only`, `openOwnerQuestions`, `blockerCode`, `decisionRef`), `council_read` `completion` + `continuitySummary`, `council_accept` `decisionRef`, `council_steer` `expected_brief_revision` CAS guard, serialized `idempotency_key` on `council_start`, REST `GET /api/councils/:id` `diagnostics`, and War Room actionable Chair/quorum diagnostic banner + 1-click Retry/Switch Chair buttons.
* **M10.4 (Completed — PR #36):** Automated 15-scenario `CI-308110` & BYOO acceptance suite (`apps/hub/test/m10-4-byoo-scenarios.test.ts`). Next operational step: run rapid live verification across `>= 2` interchangeable orchestrators alongside Milestone 11 zero-config onboarding (see [docs/architecture.md](architecture.md)).

### Security Invariants & Measurable Success Criteria
* **Invariants ([docs/SECURITY.md](SECURITY.md)):** Never weaken `checkRoomScope`, `council:vendor_verified`, or `VENDOR_MISMATCH`; never count relayed/unverified posts toward verified quorum; never auto-spill to paid cloud without `allowPaidCloudSeats: true`; never expose raw tokens or cross-workspace existence in diagnostics.
* **Success Criteria:** `15/15` `CI-308110` regression scenarios pass in CI; `100%` of autonomous councils survive client disconnect; Chair recovery resumes synthesis with `0` `briefRevision` increments and `0` duplicate charges; `>= 2` interchangeable orchestrators complete live handoffs cleanly.

---

## 6. Operational Status & Rapid Live Verification

* **Production Readiness (`councilit.ai` / `mcp.councilit.ai`):** All 15 MCP tools (including `council_capabilities`, `council_recover`, `council_handoff`, and `council_evidence`) are live; `devin-council-bot` reports `workspace_chair_active`; `CI-308110` was accepted externally (`sha256:006fcf7ab1a4`) and returns full `diagnostics` + `decisionRef`.
* **Next Step (Rapid Test -> Fix -> Deploy -> Retest):** Milestones 11 (zero-config onboarding), 12 / 12.5 (Evidence Library + native multimodal parity + 4th-vendor Grok), 13 (Council Delta value-add & scoped `7d`/`30d`/`all` leaderboard), `v0.4.1` (`CI-CB08B6` Betty Lane 4-vendor multimodal + web-grounded pilot), and `v0.5.0` (Milestone 14 Editorial Studio UX, core modularization & MCP `tools/list_changed`) are now shipped (see [docs/architecture.md](architecture.md)). Continue exercising `>= 2` interchangeable orchestrators live on real decisions while advancing into Milestone 15 operational simplicity, remaining core modularization, and Evidence Phase B.
