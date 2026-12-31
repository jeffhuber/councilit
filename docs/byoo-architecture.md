# Bring Your Own Orchestrator (BYOO): Architecture, Incident Analysis & Roadmap

* **Status:** Active Design & Roadmap (Milestone 10 — M10.1 shipped in PRs #26 & #28; reconciled against `main` @ `a9c9660`, [docs/architecture.md](architecture.md), and [docs/SECURITY.md](SECURITY.md))
* **Origin:** Live 4-vendor dogfooding incident (`CI-308110`: T3 Code orchestrator + Claude/Codex/Gemini/Grok + Devin Chair) and owner vendor-independence direction
* **Guiding Principle:** The council belongs to the user, not the agent or conversation that started it. Orchestrators, Chairs, participants, and execution environments are interchangeable; protocol enforcement, provenance, and decision history persist in the Hub.

---

## 1. Forensic Root Cause of Incident `CI-308110` (Read-Only Investigation)

Live council `CI-308110` is preserved untouched as a regression reference. Investigation used strictly read-only Hub state inspection, Devin session events (`7ad862b636434ba881fa3d395f403437`), and read-only `council_inbox` verification (zero mutations, zero credentials exposed).

### Verified Facts
1. **Hardcoded `manual` + Devin defaults on `council_start`:** Created `2026-12-31T10:00:58Z` (`workspaceId: personal`, `chairSeatId: devin-council-bot`, `quorumCount: 2`, `allowPaidCloudSeats: false`) with three `manual` proposer seats (`claude`, `chatgpt`, `antigravity`).
2. **External relay isolated cleanly (zero quorum spoofing):** At `10:03:46Z`, T3 submitted `ctr_984760dd` (`proposal`). Because its OAuth token (`tok_3dd8e24d`) lacked `council:vendor_verified` and collided with seated `chatgpt`, `apps/hub/src/mcp.ts` isolated it as `oauth_alias:tok_3dd8e24d` (`vendor: custom`, `vendorVerified: false`, `0` verified vendors) and rightly rejected `council_propose_draft` with `VENDOR_MISMATCH`.
3. **Webhook delivery succeeded (`HTTP 200`), but Chair token was locked to an older pilot room:** At `10:04:14Z`, Blind Round 1 unsealed, Chair assignment `asgn_3fdf28a8` (`synthesizing`, lease `10:19:14Z`) was created, and `devin_webhook: HTTP 200` delivered (`tr_227bfb59`). Six seconds later (`10:04:20Z`), Devin called `council_read` on `CI-308110` and was refused by `checkRoomScope` (`FORBIDDEN_ROOM`). Read-only `council_inbox` with `SEAT_TOKEN_DEVIN_COUNCIL_BOT` returned **only 1 council: `CI-PILOT-SUV`**, proving the live Devin token is a legacy Milestone 0 room-scoped token (`councilId = "CI-PILOT-SUV"`) issued before `POST /api/councils/:id/tokens` began issuing workspace-scoped Chair tokens (`councilId = null` when `council:chair` is granted).
4. **Lease expiry degraded the council with no non-destructive recovery path:** At `10:19:24Z`, `asgn_3fdf28a8` expired (`tr_beb392aa`), transitioning `CI-308110` to `status: degraded` with `draftsCount: 0`. T3 posted a final external summary (`ctr_cccb6c9f`, `kind: answer`, `10:49:08Z`), which the Hub stored under `oauth_alias:tok_3dd8e24d` without triggering synthesis. Today, only `council_steer` can re-wake a degraded Chair—which increments `briefRevision` and stales valid Round 1 work.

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

### Gaps Mapped to the Four Requirements
1. **Req 1 — Orchestrator-to-Chair Handoff (Missing):** No structured handoff tool or durable `HandoffRecord` (`received -> assigned -> read -> acted_on`) lets an orchestrator pass external proposals, critiques, and a preliminary synthesis to an authenticated Chair without impersonating the Chair or bumping `briefRevision`.
2. **Req 2 — Auth Preflight & Non-Destructive Recovery (Partial):** `handoffTrace` records `wake_sent` (`HTTP 200`) but does not verify whether a valid Chair credential exists before dispatch, does not distinguish delivery from authenticated read/start, lacks structured `blockerCode` diagnostics, and lacks `council_recover` / `POST /api/councils/:id/recover` to refresh expired Chair leases or swap Chairs without mutating `briefRevision`.
3. **Req 3 — External Deliberation Import & Provenance (Partial):** `council_post` only tracks `vendorVerified?: boolean`; it lacks structured external provenance (`sourceOrchestrator`, `sourceHarness`, `claimedParticipant`, `claimedModel`, `observedModel`, `sourceRef`), multi-item deliberation import, non-state `assuranceLevel` metadata, and actionable `VENDOR_MISMATCH` remediation.
4. **Req 4 — Completion Contract, Portable Inbox & Stall UX (Partial):** `council_start` still defaults to `devin-council-bot` + `manual`; `council_inbox` and `council_read` omit structured completion/blocker/assurance/inbox fields; `council_steer` lacks `expected_brief_revision` CAS; War Room shows a bare `"Degraded"` pill instead of an actionable recovery banner.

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

### Minimal MCP Tool Surface (+2 New Tools Beyond M10.1; Extend Existing Tools Elsewhere)
Avoid tool proliferation (`council_import`, `council_status`, `council_result`, `council_preflight` are cleanly subsumed by existing tools):
* **Extend `council_capabilities`:** Add workspace Chair credential readiness (`chairTokenHealth: { [seatId]: 'workspace_chair_active' | 'room_scoped_only' | 'missing' }`) without exposing token secrets.
* **Extend `council_start`:** Replace Devin+`manual` defaults with `panel: 'auto' | 'runner_cli' | 'hosted_cloud' | 'offline_ollama' | 'manual'`, `chair: 'auto' | 'hub-chair' | 'runner_cli' | 'ollama' | '<seatId>'`, optional `idempotencyKey`, and advisory `orchestrator` metadata. `panel: 'auto'` resolves `runner_cli` -> `offline_ollama` (runner online & >= 2 distinct local families) -> `hosted_cloud` **only** if `allowPaidCloudSeats: true` -> `manual` fail-closed. Returns initial `chairReadiness` warnings before dispatch.
* **Extend `council_post` (External Deliberation Import):** Accept optional `provenance: 'relayed_by_orchestrator'` and `externalEntries[]` (`claimedParticipant`, `claimedModel`, `observedModel?`, `sourceOrchestrator`, `sourceHarness`, `originalTimestamp?`, `sourceRef?`, `kind`, `summary`, `body`, `findings?`). Enforces four provenance tiers (`verified_vendor`, future `execution_receipt`, `relayed_by_orchestrator`, `unverified_direct`): only `verified_vendor` counts toward verified quorum or verified Chair; imported critiques remain visible and subject to `Quorate` dispositions.
* **Add `council_handoff` (New):** Owner/orchestrator-to-Chair transfer (`council_id`, `expected_brief_revision`, `idempotency_key`, `preliminary_synthesis`, `disagreements[]`, `external_critiques[]`, `recommended_next_action`). Persists a `HandoffRecord` (`received -> assigned -> read -> acted_on`), wakes the authenticated Chair, and returns `{ handoffId, status, chairSeatId, assignmentId, chairReadiness }` without impersonating the Chair or bumping `briefRevision`.
* **Add `council_recover` (New + `POST /api/councils/:id/recover`):** Owner-only recovery (`council_id`, `action: 'retry_assignment' | 'reassign_chair'`, `new_chair_seat_id?`, `expected_brief_revision`, `idempotency_key`). Refreshes expired/stalled Chair leases or swaps to another authorized Chair (`hub-chair`, runner CLI, etc.) while preserving `briefRevision`, prior contributions, and duplicate-execution fencing.
* **Extend `council_read` & `council_inbox` (Completion, Diagnostics & Portable Inbox):** Return deterministic `completion` + `diagnostics` (`phase`, `chairSeatId`, `blockerCode`, `assuranceLevel`, `verifiedVendorCount`, `unverifiedContributionCount`, `quorumMet`, `latestDraftHash`, `openBlockingFindings`, `terminal`, `recommendedNextAction`, `warRoomUrl`, `decisionRef`) plus `council_inbox(include_archived?, needs_attention_only?)` with `openOwnerQuestions`.
  * **Blocker codes:** `NONE`, `AUTH_REQUIRED`, `TOKEN_ROOM_MISMATCH`, `SEAT_NOT_GRANTED`, `CHAIR_SCOPE_MISSING`, `VENDOR_ATTESTATION_REQUIRED`, `ASSIGNMENT_EXPIRED`, `WAKE_UNACKNOWLEDGED`, `RUNNER_OFFLINE`, `PROVIDER_UNAVAILABLE`.
  * **Assurance level (metadata only—zero extra state-machine states):** `verified_council` | `hybrid_council` | `externally_deliberated_chair_reviewed` | `advisory_insufficient_quorum`.
* **Extend `council_steer`:** Optional `expected_brief_revision` CAS guard returning `STALE_BRIEF_REVISION` + current revision on concurrent orchestrator edits.

### Persistent Authenticated Chair Configuration & Immediate Devin Fix
* **Recommended Model (Already Supported in Hub):** One revocable workspace-scoped Chair token per workspace (`councilId: null`, `scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified']`), which `checkRoomScope` confines strictly to councils in that workspace where `council.chairSeatId === auth.seatId` (no owner privileges, no non-chaired room access, no cross-workspace access). Compare with ephemeral per-turn tokens (used by paired runners over WSS): persistent workspace Chair tokens fit outbound-webhook external bots like Devin where the Hub cannot push secrets over a local WSS tunnel; long-term, `/settings` should expose 1-click list/rotate/revoke for workspace Chair tokens (never pasting secrets in ordinary agent chat).
* **Smallest Immediate Fix for Devin on `councilit.ai` (Owner-Authorized Only — Not Executed Yet):**
  1. Rotate Devin's `MCP_COUNCIL_IT_KEY` from the legacy `CI-PILOT-SUV` room-scoped token to a workspace-scoped `council:chair` token (`councilId: null`, `workspaceId: personal`, `seatId: devin-council-bot`, `vendor: cognition`) via `POST /api/councils/:id/tokens` with `scopes: ['council:read', 'council:post', 'council:chair', 'council:vendor_verified']` (and revoke the old SUV-locked token).
  2. Do **not** weaken `checkRoomScope` or grant `council:owner`. Keep `CI-308110` untouched until the owner explicitly asks to recover it.

### Actionable War Room Stall UX
Replace the bare `"Degraded"` pill with a contextual banner driven by `diagnostics.blockerCode` (e.g., *"Chair synthesis blocked (`WAKE_UNACKNOWLEDGED` / `ASSIGNMENT_EXPIRED`): `devin-council-bot` received the wake (`HTTP 200`) but did not read or draft before lease expiry. 2 external contributions received."*), offering 1-click **Retry Chair Assignment**, **Switch Chair (e.g., Built-in Hub Chair)**, and **Inspect Seat Auth**.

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

## 5. Prioritized Implementation Plan (Independently Reviewable `<= 350` LOC PRs)

* **M10.1 (Completed — PRs #26 & #28):** Canonical War Room URLs, `mcp.<root>` browser & Google Sign-In bounce, `council_capabilities`, and MCP `council_start` `enableWebGrounding`/`includeDecisionMemory`/`acknowledgment_hash`.
* **M10.2a (~260 LOC) — Autonomous `council_start` & Chair Auth Preflight:** Vendor-neutral `panel: 'auto'` / `chair: 'auto'` defaults (strict zero-silent-paid-spillover), `store.hasActiveChairToken(workspaceId, seatId)` preflight exposed in `council_capabilities` and `council_start` (`chairReadiness`), and structured `blockerCode` derivation.
* **M10.2b (~260 LOC) — External Deliberation Import, Provenance & `VENDOR_MISMATCH` Remediation:** `council_post` `provenance` + `externalEntries[]` (strictly non-quorum, anti-whitewashing critiques preserved), `assuranceLevel` metadata, actionable `VENDOR_MISMATCH` remediation payload, and War Room/readout provenance badges.
* **M10.3a (~280 LOC) — Non-Destructive Recovery & Explicit Orchestrator-to-Chair Handoff:** `council_recover` + `POST /api/councils/:id/recover` (`retry_assignment` / `reassign_chair` without bumping `briefRevision`) and `council_handoff` (durable `HandoffRecord` with `expected_brief_revision` + `idempotency_key` + Chair wake).
* **M10.3b (~260 LOC) — Portable Human Inbox, Completion Contract & Actionable Stall UX:** Enriched `council_inbox` / `council_read` (`completion`, `diagnostics`, `openOwnerQuestions`, `continuitySummary`, `decisionRef`), `council_steer` `expected_brief_revision` CAS guard, `council_start` `idempotencyKey`, and War Room actionable Degraded/Blocked banner + 1-click Retry/Switch Chair actions.
* **M10.4 (~220 LOC) — 15-Scenario `CI-308110` Regression Suite & Two-Week Pilot:** Automated Vitest fixture suite covering all 15 acceptance scenarios (T3+Devin handoff, HTTP 200 wake + denied room access, room-locked Chair token detection, non-destructive recovery, 4-proposal external import & non-quorum counts, Chair impersonation rejection, Chair synthesis adoption, duplicate handoff/webhook idempotency, steer during recovery, disconnect/reconnect, cross-orchestrator handoff, completion contract, cross-workspace rejection, standalone operation without T3/Code Mower), followed by a 2-week live pilot across `>= 2` interchangeable orchestrators.

### Security Invariants & Measurable Success Criteria
* **Invariants ([docs/SECURITY.md](SECURITY.md)):** Never weaken `checkRoomScope`, `council:vendor_verified`, or `VENDOR_MISMATCH`; never count relayed/unverified posts toward verified quorum; never auto-spill to paid cloud without `allowPaidCloudSeats: true`; never expose raw tokens or cross-workspace existence in diagnostics.
* **Success Criteria:** `15/15` `CI-308110` regression scenarios pass in CI; `100%` of autonomous councils survive client disconnect; Chair recovery resumes synthesis with `0` `briefRevision` increments and `0` duplicate charges; `>= 2` interchangeable orchestrators complete live handoffs in the 2-week pilot.

---

## 6. Decisions Requiring Owner Input

1. **Rotate Devin's `MCP_COUNCIL_IT_KEY` to a workspace-scoped `council:chair` token (Recommended: Yes, once you're ready to update Devin Brain):** Fixes Devin Chair access across all `personal` councils while keeping strict `chairSeatId` scoping and zero owner privileges. *(Alternative: rely on `hub-chair` / paired Mac Studio Runner Chair by default and reserve Devin for explicit engineering councils.)*
2. **Preserve `CI-308110` untouched vs. recover it after M10.3a ships (Recommended: Keep `CI-308110` untouched as a historical artifact and run a fresh pilot council):** Preserves clean incident history while verifying recovery on automated fixtures and a new test council.
3. **Proceed with M10.2a -> M10.2b -> M10.3a -> M10.3b -> M10.4 sequentially (Recommended: Yes):** Keeps every PR `<= 350` LOC, independently reviewable, and immediately testable against `CI-308110` failure modes.
