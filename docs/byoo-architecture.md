# Bring Your Own Orchestrator (BYOO): Architecture, Compatibility & Roadmap

* **Status:** Proposed Design & Roadmap (Milestone 10), reconciled against `main` (`1e92e40`), [docs/architecture.md](architecture.md), and [docs/SECURITY.md](SECURITY.md)
* **Origin:** Live 4-vendor council (`CI-308110`: Claude, Codex, Gemini, Grok) + owner vendor-independence clarification
* **Guiding Principle:** The user owns the work. Orchestrators, Chairs, participants, and execution environments are interchangeable. Decisions, provenance, dissent, and history survive changes in agents, models, and hosts.

---

## 1. Current Implementation Assessment (`main` @ `1e92e40`)

Council It already implements the hard core required for BYOO. Most gaps are MCP ergonomics, vendor-neutral defaults, and provenance clarity—not missing infrastructure.

### Already Implemented (Reuse Directly)
* **Deterministic Protocol Keeper (`packages/shared/src/protocol.ts`):** Blind Round 1 sealing, distinct-vendor quorum, anonymized P0/P1/P2 critique, `Quorate` anti-whitewashing merge rules, CAS `briefRevision`, `draftHash`-bound `Accept` (`text_only_no_external_action`), and hard spend caps.
* **Disconnect-Resilient Hub Execution (`apps/hub/src/cloud-seats.ts`, `runner-ws.ts`, `wakes.ts`):** Once a council is created with autonomous seats (`byok_api` + built-in `hub-chair`, paired outbound `push_runner` CLIs, or loopback Ollama including local Chair synthesis), the Hub runs Blind R1 -> Synthesis -> Critique -> Revision and reaps expired leases even if the initiating client disconnects.
* **Auth & Security Boundaries (`apps/hub/src/auth.ts`, `docs/SECURITY.md`):** OAuth 2.1 DCR with PKCE `S256`, explicit opt-in `council:owner` and `council:vendor_verified` scopes, server-enforced identity, `untrusted_peer_data` framing, per-workspace `finalizeWorkspaces`, and SSRF-hardened `SEP-3415` webhooks (`webhook-safety.ts`).
* **Durable Continuity & Inbox Primitives:** Postgres state + `ownerQueue` ("Needs You"), Decision Memory recall, `archived` flag, and Cross-Vendor Rubric Judge.

### Concrete Gaps (Evidenced by Live Experiment `CI-308110` + Code Audit)
1. **Non-BYOO `council_start` MCP defaults (`apps/hub/src/mcp.ts:1402-1455`):** Default `seats` hardcodes `chairSeatId: 'devin-council-bot'` and three `manual` seats instead of auto-selecting live autonomous Hub backends (paired runner CLIs, opted-in hosted cloud + `hub-chair`, or local Ollama). MCP `council_start` also omits `enableWebGrounding`, `includeDecisionMemory`, and idempotency keys.
2. **No MCP capability discovery:** War Room has `GET /api/capabilities`, but MCP has no `council_capabilities` tool for an orchestrator to discover online runners, local models, or configured cloud providers before convening.
3. **Unattested vs. relayed provenance (`CI-308110` finding):** `apps/hub/src/mcp.ts` rightly preserved fail-closed attestation—stripping `vendorVerified: false` on unattested seats and rejecting unattested Chair publication with `VENDOR_MISMATCH`—but `Contribution` lacks a distinct `relayed_by_orchestrator` classification and `VENDOR_MISMATCH` lacks structured remediation guidance.
4. **War Room deep-link & Google OAuth `mcp.` mismatch (`apps/hub/src/mcp.ts:1463`, `auth.ts:765-775`):** `council_start` returns `https://mcp.<root>/?council=...`, and `/auth/google/start` on `mcp.<root>` sends an unregistered `redirect_uri` to Google (unlike `/oauth/authorize`, which already bounces via `getMcpRootHostname()`).
5. **Incomplete portable human inbox & continuity summary (`apps/hub/src/mcp.ts:908-960`):** `council_inbox` omits `warRoomUrl`, `archived`, `openOwnerQuestions` (`ownerQueue`), `needsOwnerAction`, `latestDraftHash`, and `accepted` (`decisionRef`); `council_read` lacks a single compact continuity/handoff block for an incoming orchestrator.
6. **No CAS guard on `council_steer`:** `council_steer` lacks optional `expected_brief_revision`, allowing two orchestrators to blindly stack conflicting steers without detecting stale context.

### Complexity & Redundancy to Avoid
* **Retire Devin-privileged defaults:** Treat Devin as one optional orchestrator/Chair/seat alongside all others—never the hardcoded MCP default.
* **Unify `warRoomUrl` formatting:** Deduplicate `mcp.ts`, `slack.ts`, `email-intake.ts`, and `cli.ts` behind one `resolveWarRoomBaseUrl(publicBaseUrl)` helper.
* **No new lock server, project tracker, or shared inbox DB:** Monotonic `briefRevision` CAS + `draftHash` binding + read-only `council_inbox` aggregation are sufficient and keep Council It independent of Code Mower.
* **Never weaken `council:vendor_verified` or `VENDOR_MISMATCH`:** Fix orchestrator ergonomics via Hub-managed autonomous execution and explicit relayed provenance, not weaker attestation.

---

## 2. Simplest Viable BYOO Architecture

### Five Explicit Roles (Strictly Separated)
| Role | Responsibility | Boundary |
| :--- | :--- | :--- |
| **Owner** | Objectives, workspace ACLs, paid-cloud opt-in, final `Accept` | Only actor who can approve text (`draftHash`-bound, zero external actions). |
| **Orchestrator** | Initiates, monitors, steers, summarizes, hands off | Interchangeable; advisory label only; never required to be Chair. |
| **Chair** | Synthesizes proposals and adjudicates P0/P1 findings | Single-writer per draft; independently authenticated (`hub-chair`, runner ephemeral `council:chair`, or attested seat token). |
| **Participant** | Blind Round 1 proposal + anonymized P0/P1/P2 critique | Server-attributed identity; independently verified seats count toward quorum. |
| **Executor** | Performs separately authorized downstream work (e.g., Code Mower) | Strictly outside Council It; consumes read-only `decisionRef` only. |

### Hub-Owned Autonomous Execution
An initiating agent makes two minimal tool calls and can immediately disconnect:
1. `council_capabilities(workspaceId?)` -> returns available panels (`runner_cli`, `hosted_cloud`, `offline_ollama`, `manual`), online runner CLIs/Ollama models, configured cloud vendors, and valid Chair options.
2. `council_start({ title, problem, panel: 'auto', chair: 'auto', deliberationDepth, allowPaidCloudSeats, enableWebGrounding, includeDecisionMemory, idempotencyKey })` -> Hub resolves a vendor-neutral panel (`runner_cli` if runner online -> `offline_ollama` if runner online with >= 2 local families -> `hosted_cloud` + `hub-chair` **only** if `allowPaidCloudSeats: true` -> `manual` fail-closed; zero silent paid spillover), returns `{ councilId, warRoomUrl, panelResolved, chairSeatId, wakes }`, and executes all rounds asynchronously via Hub + Runner.

### Three-Tier Provenance Model (Fail-Closed Attestation Preserved)
| Provenance | How Established | Counts Toward Verified Quorum / Chair? |
| :--- | :--- | :--- |
| `verified_vendor` | Hub-invoked `byok_api` / `hub-chair`, paired runner ephemeral turn token, direct per-seat/Chair Bearer token for a verified vendor, or OAuth/owner token carrying `council:vendor_verified` matching seat vendor | **Yes** |
| `unverified_direct` | Direct seat/OAuth post without `council:vendor_verified` or custom vendor | **No** (visible, clearly badged) |
| `relayed_by_orchestrator` | Explicitly relayed contribution posted via an orchestrator token (`relayed: true` / `relayedFrom`) | **No** (visible with relay attribution; never satisfies verified quorum or verified Chair) |

When `VENDOR_MISMATCH` occurs, the Hub returns structured remediation (e.g., rerun with `panel: 'hosted_cloud'` / `panel: 'runner_cli'` + `chair: 'auto'`, or authenticate the Chair with its own `council:chair` token).

### Minimal Portable MCP Floor & Continuity Contract
* **Tools-first floor (JSON + concise text + canonical `warRoomUrl`):** `council_capabilities` (new), `council_start`, `council_inbox`, `council_read`, `council_open`, `council_wait`, `council_steer`, `council_accept`, plus existing participant/Chair tools (`council_post`, `council_propose_draft`, `council_ask_owner`, `council_unseal`). `SEP-3415`, Resources, and Prompts remain optional enhancements.
* **Safe orchestrator handoff (no lock server):**
  * Optional `expected_brief_revision` on `council_steer` rejects stale steers with `STALE_BRIEF_REVISION` + current revision.
  * Optional `idempotencyKey` on `council_start` prevents duplicate council creation on retries/reconnects.
  * Optional advisory `orchestrator` metadata (`{ clientName, updatedAt }`) recorded on start/steer for human visibility only (never authoritative for permissions).
  * `council_read` includes a compact `continuitySummary` (`status`, `briefRevision`, `openOwnerQuestions`, `pendingSeats`, `latestDraftHash`, `openBlockingFindings`, `nextOwnerAction`, `warRoomUrl`, `decisionRef`).
* **Portable Human Inbox & Optional Downstream Handoff:**
  * `council_inbox(include_archived?, needs_attention_only?)` returns per-council `warRoomUrl`, `archived`, `openOwnerQuestions` (from `ownerQueue`), `needsOwnerAction`, `latestDraftHash`, and `decisionRef` (`{ councilId, workspaceId, title, briefRevision, draftVersion, draftHash, acceptedAt, warRoomUrl, scopeNote: 'text_only_no_external_action' }`).
  * External aggregators (such as Code Mower's *Needs You* view) poll or subscribe read-only; authoritative answers and `Accept` remain in Council It. Council It never requires Code Mower or any engineering tool.

---

## 3. Agent Compatibility Matrix

Status legend: **Verified** (tested live on `councilit.ai` / CI), **Documented** (vendor-documented or wired in code, pending end-to-end live BYOO run), **Planned** (not yet implemented or blocked on harness capability).

| Harness | MCP Auth | Initiate (`council_start`) | Verified Participation | Chair Capability | Event Wake (`SEP-3415`/Webhook) | Poll / Schedule Fallback | Background Autonomy | Artifact Retrieval & Handoff |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Grok Bot** | Documented (Custom MCP / Bearer) | Documented | Documented (via seat token) | Documented | Documented (`GROK_WEBHOOK_URL`) | Documented (Routines) | Documented | Documented |
| **Claude Duet** | Verified (OAuth 2.1 DCR) | Verified | Verified (`council:vendor_verified`) | Documented | Planned (no inbound webhook) | Documented (Heartbeat/Manual) | Planned | Verified |
| **ChatGPT Dot** | Verified (OAuth 2.1 DCR) | Verified | Verified (`council:vendor_verified`) | Documented | Documented (`SEP-3415` HMAC) | Verified (`council_wait` <= 50s) | Documented | Verified |
| **Meta Muse** | Planned / Documented | Planned | Documented (Email/MCP) | Planned | Planned (Email bridge) | Documented (Scheduled check) | Planned | Planned |
| **Gemini Agent / Tasks in Gemini** | Documented (OAuth 2.1 DCR) | Documented | Documented | Documented | Documented (Email trigger) | Documented (Saved Skill) | Documented | Documented |
| **Antigravity** | Verified (OAuth / Bearer / CLI) | Verified | Verified (Runner `agy -p` / MCP) | Verified (Runner `council:chair`) | Verified (Runner WSS) | Verified (`council_wait`) | Verified (via Runner) | Verified |
| **Devin** | Verified (Bearer `MCP_COUNCIL_IT_KEY`) | Verified | Verified (Seat token) | Verified (`council:chair` + Webhook) | Verified (`DEVIN_WEBHOOK_URL`) | Verified (`council_wait`) | Verified | Verified |
| **Codex** | Verified (Runner `codex exec` / MCP) | Verified | Verified (Runner ephemeral token) | Verified (Runner `council:chair`) | Verified (Runner WSS) | Verified (`council_wait`) | Verified (via Runner) | Verified |
| **Claude Code** | Verified (Runner `claude -p` / MCP) | Verified | Verified (Runner ephemeral token) | Verified (Runner `council:chair`) | Verified (Runner WSS) | Verified (`council_wait`) | Verified (via Runner) | Verified |
| **T3 Code** | Verified (`CI-308110`, MCP) | Verified (`CI-308110`) | Relayed only unless per-vendor attested | Requires Hub/Runner Chair (`VENDOR_MISMATCH` verified) | Planned | Verified (`council_wait` / poll) | Via Hub Autonomous Mode | Verified (`CI-308110`) |

Clients without inbound webhooks (e.g., Claude Duet, T3 Code, interactive IDE sessions) remain first-class interactive orchestrators because the **Hub owns council execution** after `council_start`.

---

## 4. Prioritized Roadmap (Milestone 10: BYOO)

All slices target `<= 350` LOC per PR, reuse existing Hub/Runner/Protocol primitives, and require zero new infrastructure services.

1. **M10.1 — Canonical War Room URLs, Google OAuth `mcp.` Bounce & `council_capabilities` (~180 LOC)**
   * Unify `resolveWarRoomBaseUrl(publicBaseUrl)` across `mcp.ts`, `slack.ts`, `email-intake.ts`, and `cli.ts`; redirect browser `GET /` (preserving `?council=...`) and `/auth/google/start` on `mcp.<root>` to `https://<root>`.
   * Add read-only `council_capabilities` MCP tool and expose `enableWebGrounding` + `includeDecisionMemory` on MCP `council_start`.
   * **Acceptance Criteria:** Clicking a `warRoomUrl` returned by `council_start` lands on `https://councilit.ai/?council=...` with zero Google OAuth `redirect_uri_mismatch`; old `https://mcp.councilit.ai/?council=...` links redirect cleanly; `council_capabilities` accurately reports workspace runner/Ollama/cloud availability without leaking cross-workspace data.
2. **M10.2 — Hub-Owned Autonomous `council_start` & 3-Tier Provenance (~300 LOC)**
   * Replace hardcoded `devin-council-bot` + `manual` default in `mcp.ts` with `panel: 'auto' | 'runner_cli' | 'hosted_cloud' | 'offline_ollama' | 'manual'` and `chair: 'auto' | 'hub_chair' | 'runner_cli' | 'ollama' | '<seatId>'` (never triggering paid cloud without explicit `allowPaidCloudSeats: true`).
   * Add explicit `provenance: 'verified_vendor' | 'unverified_direct' | 'relayed_by_orchestrator'` on contributions (fail-closed quorum excluding relayed/unverified posts) and actionable remediation hints on `VENDOR_MISMATCH`.
   * **Acceptance Criteria:** Calling `council_start({ title, problem, panel: 'auto', deliberationDepth: 'thorough', allowPaidCloudSeats: true })` completes Blind R1 -> Synthesis -> Critique -> Revision unattended after the caller disconnects; relayed posts never count toward verified quorum; `VENDOR_MISMATCH` remains fail-closed with actionable remediation.
3. **M10.3 — Portable Human Inbox, Continuity Handoff & `decisionRef` (~240 LOC)**
   * Enrich `council_inbox` with `warRoomUrl`, `archived`, `openOwnerQuestions`, `needsOwnerAction`, `latestDraftHash`, `decisionRef`, and optional `include_archived` / `needs_attention_only` filters.
   * Add optional `expected_brief_revision` CAS guard to `council_steer`, optional `idempotencyKey` to `council_start`, advisory `orchestrator` metadata, and compact `continuitySummary` + `decisionRef` in `council_read` / `council_accept`.
   * **Acceptance Criteria:** A second orchestrator with zero prior chat history recovers full status, open questions, draft, and dissent in one `council_read`; stale concurrent steers fail with `STALE_BRIEF_REVISION`; duplicate `idempotencyKey` returns the original council without spawning a second run.
4. **M10.4 — Cross-Harness Matrix Verification & Two-Week Dogfooding Pilot (Docs/Tests)**
   * Exercise live MCP flows across accessible harnesses and promote verified cells from `Documented` to `Verified` in Section 3.
   * **Acceptance Criteria:** Compatibility matrix backed by dated test council IDs; zero regressions in `npm run build && npm run typecheck && npm test`.

---

## 5. Two-Week BYOO Dogfooding Pilot

Run 6–8 real decisions (mix of non-engineering strategy/research/personal decisions + 1–2 optional architecture decisions) over two weeks once M10.1–M10.3 ship:
* **Week 1 — Disconnect-Resilient Hub Execution & Orchestrator Handoff:**
  1. Initiate a `thorough` council from **Orchestrator A** (e.g., T3 Code or ChatGPT Dot) using `council_capabilities` + `council_start(panel: 'auto')` and immediately close Orchestrator A's session.
  2. Verify the Hub + Runner / Hosted Cloud completes Blind R1 -> Synthesis -> Round 2 Critique -> Revision unattended and surfaces `ready_to_accept` (or `needs_preference`).
  3. Open **Orchestrator B** (e.g., Claude Duet, Antigravity, or Grok Bot), call `council_inbox(needs_attention_only: true)` and `council_read`, steer once with `expected_brief_revision`, and verify stale-revision rejection on a deliberate stale steer.
* **Week 2 — Portable Inbox, Non-Engineering Independence & Optional Handoff:**
  4. Run a pure non-engineering council (investment/strategy/personal) from start to `Accept` with zero Code Mower involvement; verify `decisionRef` and War Room export.
  5. Test a relayed-contribution drill on a disposable test council to verify `relayed_by_orchestrator` is visibly badged, excluded from verified quorum, and `VENDOR_MISMATCH` returns actionable remediation.
  6. Optionally pass one accepted engineering `decisionRef` (`councilId` + `draftHash` + `warRoomUrl`) into a separate engineering session to confirm clean read-only handoff without coupling.
* **Exit Criteria:** `>= 2` interchangeable orchestrators complete real cross-session handoffs; `100%` of initiated autonomous councils survive client disconnect; `0` OAuth/deep-link failures; `0` attestation regressions.

---

## 6. Decisions Requiring Owner Input

1. **`panel: 'auto'` fallback order when local runner CLIs & local Ollama are unavailable (Recommended: `runner_cli` -> `offline_ollama` -> `hosted_cloud` only when `allowPaidCloudSeats: true` -> `manual` fail-closed):** Preserves the non-negotiable zero-silent-paid-spillover invariant—an orchestrator must explicitly opt into `allowPaidCloudSeats: true` (bounded by default `$10` / max `$20` cap) for `auto` to choose `hosted_cloud`.
2. **Allowing explicit `relayed_by_orchestrator` posts on `council_post` (Recommended: Yes, strictly non-quorum and visibly badged):** Gives orchestrators like T3 a transparent, honest way to record externally gathered drafts when desired without ever forging vendor attestation or inflating verified quorum—while steering default usage toward Hub-managed verified panels.
3. **Implementation sequencing (Recommended: Ship M10.1 immediately to fix the live `mcp.councilit.ai` `redirect_uri_mismatch` bug, then M10.2 -> M10.3):** Unblocks T3/orchestrator deep links today in a tiny ~180 LOC PR before touching `council_start` defaults and provenance.
