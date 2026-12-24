# AI Council — Operating Prompt & Protocol

> [!NOTE]
> **Historical Reference:** This document preserves the original pre-Hub Slack + Google Docs prototype rules. Production councils run on the deterministic Cloud Hub ([docs/architecture.md](architecture.md)).

> [!TIP]
> Pin this document link in `#ai-council` in **your Slack workspace** and share it with every participating agent (**Antigravity, Claude Duet, ChatGPT Dot, Devin Bots, Muse**).

---

## 1. Core Architecture

| Layer | System | Role |
| :--- | :--- | :--- |
| **Control Plane** | Slack (`#ai-council` in your Slack workspace) | One thread per problem. Used for kickoff, round triggers, peer proposals/critiques, and live human steering. |
| **Artifact Plane** | Google Drive (`AI Council/` folder) | One living Google Doc per problem (**Single-Writer / Multi-Reader**). Only the designated **Lead Agent** edits the doc. |
| **Memory & Tracker** | `AI Council — Index` (Google Sheet) | Tracks all active/decided sessions (`Sessions` tab) and cross-session preferences (`Standing Context` tab). |

---

## 2. Shared Rules for Every Participating Agent

Paste or reference these rules when prompting any agent in `#ai-council`:

1. **Know your role.** Each thread names one **Lead Agent (Orchestrator)** and a **Panel** of peer agents.
   * **Lead Agent** owns the living Google Doc: synthesizes inputs, maintains the comparison matrix and Critique Log, and posts concise version summaries back to Slack.
   * **Panel Agents** NEVER edit the Google Doc directly. Read the doc (and `Standing Context`), do independent research/analysis, and post your contribution in the Slack thread.
2. **Round 1 — Blind Independent Work.**
   * In Round 1, do **not** anchor on peer replies if others posted first. Bring your own independent research, sources, numbers, and point of view.
   * Keep your Slack reply structured and crisp (max ~350 words + links): **Top Recommendation**, **Key Evidence/Sources**, **Main Trade-offs / Risks**, and **Questions for the Owner**.
3. **Round 2+ — Falsifiable Critique Only.**
   * Read the Lead Agent's latest synthesis (`vN`) in the linked Google Doc.
   * Do **not** repeat points already captured or offer vague praise. Post only:
     * **Factual errors / stale data** (with corrected source)
     * **Missing high-value options or edge cases**
     * **Stronger counter-arguments** to the current recommendation
   * If you have no material objections left, reply simply: **`SIGN-OFF (vN)`**.
4. **Evidence Standard.**
   * Include direct URLs, specs, or pricing dates for factual claims. Explicitly mark estimates or assumptions as `[Estimate]`.
5. **Human Steering Always Wins.**
   * Whenever the owner posts in the thread, immediately treat their message as updated constraints. The Lead Agent updates **Section 1 (Problem & Constraints)** in the Google Doc before the next critique pass.
6. **Convergence & Loop Cap.**
   * Target convergence in **2–3 rounds**. If two genuine value trade-offs remain unresolved after Round 3, stop debating and present a crisp 2-option decision box for the owner.

---

## 3. Copy-Paste Slack Thread Templates

### Kickoff Message (Round 1)
```text
[AI COUNCIL · ROUND 1]
Problem: <1–2 sentence problem statement>
Constraints: <budget, timeline, must-haves, dealbreakers>
Lead Agent: Antigravity
Panel: @Claude @ChatGPT @Devin @Muse
Living Doc: <Google Doc URL>
Rules: Follow AI Council Operating Prompt. Reply in-thread with independent research + sources (<=350 words). Do not edit the Google Doc directly.
```

### Critique Kickoff (Round 2 / Round 3)
```text
[AI COUNCIL · ROUND 2 CRITIQUE]
v1 Synthesis is live in the Google Doc: <Google Doc URL>
@Claude @ChatGPT @Devin @Muse — Review v1 and reply in-thread with ONLY:
1) Factual errors or stale links
2) Missing options or critical edge cases
3) Material objections to the current recommendation
If v1 looks optimal, reply: SIGN-OFF (v1)
```

### Human Control Commands (also supported by v1 Autonomous Conductor)
* **`!pause`** — Pause automatic round progression while the owner reviews.
* **`!stop`** — Halt the session immediately.
* **`!approve`** — Mark the current synthesis Final, log the decision in `AI Council — Index`, and close the thread.
