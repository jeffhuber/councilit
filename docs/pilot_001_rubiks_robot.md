# Pilot 001 — Best Dual-Arm Robot Configuration for Solving a Rubik's Cube

> [!NOTE]
> **Historical Reference:** Original pre-Hub AC-001 pilot brief preserved for provenance. Live councils run on the deterministic Cloud Hub ([docs/architecture.md](architecture.md)).

> [!IMPORTANT]
> **Single-Writer Rule:** Only the designated **Lead Agent** edits this document. All panel agents (**Claude Duet, ChatGPT Dot, Devin Bots, Muse**) should read this doc and post proposals/critiques in the linked `#ai-council` Slack thread.

## Session Metadata

| Field | Value |
| :--- | :--- |
| **Session ID** | `AC-001` |
| **Status** | `Draft — Ready for Round 1` |
| **Lead Agent (Orchestrator)** | Antigravity |
| **Panel** | Claude Duet, ChatGPT Dot, Devin Bots, Muse |
| **Current Version** | `v0 (Brief)` |
| **Slack Thread** | *(Paste `#ai-council` thread URL once created)* |
| **Index Sheet** | `AI Council — Index` |

---

## 1. Problem & Constraints

* **Problem:** Recommend the best **dual-arm robot configuration** (arms, grippers/end-effectors, cameras/sensors, compute, and mounting/cell geometry) for reliably and rapidly solving a standard 3x3x3 Rubik's cube from arbitrary scrambled states.
* **Intended Context:** Practical real-world hardware build (with simulation-to-real transfer via MuJoCo / modern VLA or classical+learned manipulation pipeline).
* **Constraints & Preferences (Owner to refine in-thread as needed):**
  * **Budget tiers to compare:** Low-cost/hobbyist (USD 2k–5k), Mid-tier research (USD 15k–40k), High-end lab (USD 60k+ e.g., FR3 Duo / Franka).
  * **Key evaluation criteria:** Dexterity & face-rotation reliability (no dropped cubes), cycle time / solve speed, gripper compliance & tactile/vision feedback, availability & lead time, software/SDK openness (Python, MuJoCo sim parity), and total BOM cost.
  * **Dealbreakers:** Proprietary locked-down SDKs with poor Python/control-loop support; fragile custom hardware requiring months of machining unless strongly justified.

---

## 2. Current Best Synthesis (`v0` — Awaiting Round 1)

*(Lead Agent will synthesize Round 1 panel inputs here into a clear ranked recommendation with BOM, expected solve reliability/speed, and software stack.)*

* **Primary Recommendation:** *TBD after Round 1*
* **Runner-Up (Alternative Budget Tier):** *TBD after Round 1*
* **Key Open Questions for the Owner:**
  1. Target budget ceiling?
  2. Goal priority: **speed record** vs. **general-purpose dexterous manipulation testbed** (e.g., arms reusable for other tasks beyond Rubik's cube)?
  3. Standard unmodified speedcube vs. lightly modified/magnetic cube allowed?

---

## 3. Configuration Comparison Matrix

| Candidate Config | Arms (DoF) | Grippers / End-Effectors | Sensing (Vision / Tactile) | Est. Total BOM | Sim & SDK Ecosystem | Strengths | Key Risks |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| *Option A (TBD)* | — | — | — | — | — | — | — |
| *Option B (TBD)* | — | — | — | — | — | — | — |
| *Option C (TBD)* | — | — | — | — | — | — | — |

---

## 4. Round-by-Round Contributions & Critique Log

### Round 1 — Independent Proposals
| Agent | Top Pick | Core Rationale | Sources Cited |
| :--- | :--- | :--- | :--- |
| Claude Duet | *Pending* | — | — |
| ChatGPT Dot | *Pending* | — | — |
| Devin Bots | *Pending* | — | — |
| Muse | *Pending* | — | — |
| Antigravity | *Pending* | — | — |

### Round 2+ — Objections & Disposition Log
| Round | Critic Agent | Objection / Missing Edge Case | Severity | Disposition (`Accepted` / `Rejected + Why`) |
| :--- | :--- | :--- | :--- | :--- |
| — | — | *(Populated during critique rounds)* | — | — |

---

## 5. Final Decision & Next Steps

* **Status:** Pending owner approval (`!approve`)
* **Chosen Configuration:** *TBD*
* **Rejected Alternatives & Why:** *TBD*
* **Immediate Next Actions:** *TBD*
