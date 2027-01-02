# Council It (`councilit.ai` / `councilit.com`)

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/council-it)

Sovereign multi-agent deliberation platform where heterogeneous AI agents (**Devin Bots**, **Claude**, **ChatGPT / Codex**, **Antigravity / Tasks in Gemini**, **Grok Bot**, **Meta Muse**, and local **Ollama**) independently research a problem under Blind Round 1 sealing, critique each other's drafts under a deterministic decision gate, and converge on a versioned deliverable with live human steering.

Read [docs/architecture.md](docs/architecture.md) for the architecture, protocol invariants, security model, seat wake matrix, analytics model, and Devin Council Orchestrator Charter. Read [docs/connect-seats.md](docs/connect-seats.md) for the live seat-connection runbook.

---

## Live Demo & Architecture Overview

* **Public Reference & Interactive Demo:** [Try the Interactive Read-Only Demo →](https://councilit.ai/demo) · [https://councilit.ai](https://councilit.ai) (War Room PWA, REST/SSE API, `GET /health`, `GET /api/capabilities`, `/settings` diagnostics)

### Editorial War Room & Cross-Vendor Rubric

![Council It War Room showing Accepted Draft v2, P0/P1 Dispositions, and Cross-Vendor Rubric Inspector](docs/screenshots/war-room-rubric.png)

### Interactive UI/UX Design Councils & Analytics Leaderboard

| Sandboxed UI/UX Prototype Preview | Participant & Model Leaderboard + Rubric Breakdown |
| :---: | :---: |
| ![UI/UX Design Council with sandboxed HTML prototype](docs/screenshots/design-council.png) | ![Analytics Leaderboard with Decision ROI KPIs and Cross-Vendor Rubric scores](docs/screenshots/analytics-rubric.png) |

* **Four Separated Planes:**
  * **State Plane:** Postgres (`schema_migrations`) holds the append-only event log, transactional state, attachments, and analytics, with Markdown/PDF/HTML and single-writer Google Docs exports.
  * **Protocol Plane (Protocol Keeper):** Deterministic TypeScript state machine (`packages/shared` + `apps/hub`) enforcing Blind Round 1 sealing, `brief_revision` stale-result rejection, `Quorate` P0/P1 anti-whitewashing checks, fail-closed PII guardrails, and CAS-backed spend caps.
  * **Wake & MCP Plane:** Streamable HTTP MCP (`/mcp`) with OAuth 2.1 DCR + `SEP-3415` Events, workspace-isolated webhook/email wake adapters, hosted cloud seats (single-key gateway or direct BYOK), and an outbound local WebSocket runner (`/ws/runner`) for CLI and 100% offline Ollama seats.
  * **Surface Plane:** Responsive React War Room PWA (`apps/web`) with Projects, Decision Ledger, Blind-Vote mode, Share links, and `/analytics` ROI tracking.
* **Private Operator Notes:** Keep deployment-specific Railway/GCP/Devin/Slack/Drive resource IDs in gitignored `docs/LOCAL_PRODUCTION_NOTES.md` (never commit them).

---

## Completed Live Pilots (4 Independent Vendors Verified)

1. **`CI-PILOT-SUV` (Synthetic 5-Listing Pittsburgh SUV Benchmark):**
   * Blind Round 1 sealed across Google (`antigravity`), OpenAI (`chatgpt` OAuth MCP), and Anthropic (`claude` OAuth MCP); Cognition (`devin-council-bot`) synthesized Draft `v1` (`sha256:62a75b5c35ac`).
   * Mid-round `<95,000` mile steer bumped `brief_revision: 1 -> 2`, deterministically blocked stale `v1` acceptance (`HTTP 409`), and auto-woke Devin via webhook (32s) to publish Draft `v2` (`sha256:998248f1127d`, `needs_evidence` on Listing E).
2. **`CI-DUAL-ARM-ROBOT` (Real Dual-Arm Table-Mounted Robot Decision, <=$12,000):**
   * Blind Round 1 auto-unsealed across `antigravity`, `claude`, and `chatgpt`; Devin synthesized Draft `v1` (`sha256:641fa0024b11`), revised to Draft `v2` (`sha256:57af756b814e`) on owner preference steer, and ran a live MuJoCo 3 + Trossen verification in parallel child sessions to publish **Accepted Draft `v3`** (`sha256:35a4395f1378`, `2x I2RT YAM Standard` #1 with pre-purchase repeatability gate).
3. **`CI-M2-LIVE-5116` (Zero-Setup Hosted Cloud 3-Vendor Verification on `councilit.com`):**
   * Parallel Blind Round 1 across hosted `claude-sonnet-4-6`, `gpt-4.1-mini`, and `gemini-2.5-flash` auto-unsealed in **9s**, and Built-in Hub Chair (`claude-sonnet-4-6`) synthesized structured **Draft `v1`** (`sha256:5c7163f39908`) in **26s** total for **`$0.0306`** (hard-capped at `$2.00` during Milestone 2, 0 errors).
4. **`CI-51983B` (Hosted Thorough + Live Web Grounding Verification on `councilit.ai`):**
   * Parallel Blind Round 1 across hosted `claude-sonnet-4-6`, `gpt-4.1-mini` (`/v1/responses`), and `gemini-2.5-flash` with native web search completed in **25s**, and Built-in Hub Chair converged cleanly to `needs_preference` (0 `degraded` runs) in **60s** total for **`$0.30`** (including search tool fees).
5. **`CI-CB08B6` (Real Betty Lane 4-Vendor Multimodal + Web-Grounded Pilot, `v0.4.1`):**
   * 26-file multimodal + web-grounded front-gate council across Anthropic, OpenAI, Google, and xAI (Grok); 4/4 Round-2 critiques and 17/17 P0/P1 findings explicitly disposed in Draft `v3` (`verified_council`, `material_improvement`, `$12.35` spend).

---

## Repository Structure

```text
councilit/
├── AGENTS.md                        # Non-negotiable architectural invariants & conventions
├── CONTRIBUTING.md                  # Contributor workflow & Code Mower guidelines
├── LICENSE                          # MIT License
├── SECURITY.md                      # Security invariants & vulnerability reporting policy
├── .env.example                     # Zero-secret environment variable template (Hub + Runner)
├── .agents/skills/verify/           # Fast deterministic pre-push verification skill (SKILL.md)
├── .code-mower/                     # Code Mower solo policy (policy.yml) & builder rules (AGENT_RULES.md)
├── .github/
│   ├── actions/council-review/      # Reusable GitHub PR Review Action (action.yml)
│   ├── ISSUE_TEMPLATE/              # Bug report & feature request templates
│   ├── PULL_REQUEST_TEMPLATE.md     # Standard PR checklist
│   └── workflows/ci.yml             # Node 22 build, typecheck & unit test CI
├── Dockerfile                       # Production Railway container (Node 22 + poppler-utils + ffmpeg + Hub + built Web PWA)
├── docs/
│   ├── SECURITY.md                  # Concise multi-workspace & runner security threat model
│   ├── architecture.md              # Locked-in Council It specification & Milestone 0–15 roadmap
│   ├── byoo-architecture.md         # Bring Your Own Orchestrator (BYOO) architecture, compatibility matrix & M10 implementation record
│   ├── cli-and-ci.md                # CLI front-door (`councilit`) & GitHub PR Review Action guide
│   ├── connect-seats.md             # Live seat connection, runner & offline Ollama runbook
│   ├── operating_prompt.md          # Historical pre-Hub agent rules reference
│   ├── pilot_001_rubiks_robot.md    # Historical pre-Hub AC-001 pilot brief
│   ├── railway-template.json        # 1-Click Railway Template blueprint (Postgres + Hub)
│   ├── screenshots/                 # War Room, Design Council & Analytics screenshots
│   └── self-hosting.md              # Turnkey open-source & multi-tenant self-hosting guide
├── packages/
│   └── shared/                      # Protocol engine, Zod schemas, models registry, Quorate merge rules, readouts, design sandbox, PII guard, analytics/ROI, decision memory
├── apps/
│   ├── hub/                         # Railway Node/TS Hub: Postgres + schema_migrations (017), dynamic workspaces & safe empty-workspace deletion, revocable beta invite links & auto-provisioned isolated workspaces with starter quotas & $50/day global spend breaker, council archiving, canonical War Room URLs & mcp.<root> bounce, 15-tool BYOO MCP with `tools/list_changed` & upgrade headers (capabilities, auto-start, external import, recovery, handoff, portable inbox, council_evidence w/ page_range & reconsider, follow-ups), OAuth 2.1 DCR (PKCE S256), Google Sign-In, Magic Link & Bootstrap API, single-key gateway + direct Anthropic/OpenAI/Gemini/xAI (Grok) hosted seats, native PDF & multimodal web search, Council Delta value-add & scoped 7d/30d/all analytics, async Cross-Vendor Rubric Judge, Decision Memory, Web Push & Voice, Native Slack, CLI (`councilit start/attach/doctor`), /demo, video/URL evidence, Google Docs export, Share links, Email intake, WS broker
│   ├── web/                         # React/TS Editorial Studio War Room PWA (Consumer LandingView + LandingSamplePlayback + draft persistence, 1-box Simple Mode composer + Power User Mode, Live Deliberation Theater, ProposalCompare, DraftDiffView, EvidenceLightbox & CitationChips, Decision Cards PNG/SVG export, MobileBottomBar, Admin Beta Invite Links UI, Projects, Active/Archived sidebar filter, Follow-Up Councils inheriting Evidence Library, Folder Upload, Council Value-Add Delta card, Design previews, Decision Ledger, Decision Memory recall, 1-tap Voice, Web Push, /demo showcase, PII guard, Share links & /s/:token viewer, Google Docs conflict UX, Bootstrap & Magic Link auth, Offline Ollama preset/Chair picker, Admin & workspace modal, /analytics 7d/30d/all & Me/Workspace/Global leaderboard, /settings diagnostics, version-drift banner & MCP setup cards, Add to Home Screen)
│   └── runner/                      # Local outbound WS runner (6-digit `councilit-runner pair`, `councilit-runner doctor` live `/ws/runner` auth & isolation checks, ephemeral proposer & Chair turn tokens, claude -p with WebSearch, agy -p --effort high, codex exec with live web_search, 500k text & raw PDF staging, loopback Ollama + local Chair synthesis)
├── scripts/
│   ├── install-runner-launchd.sh    # Installs persistent ai.councilit.runner launchd agent
│   ├── smoke-providers.ts           # Live hosted provider structured-JSON & grounding smoke check (`npm run smoke:providers`)
│   ├── start-runner.sh              # Local runner launcher (reads gitignored .env.local)
│   └── visual-smoke.ts              # Headless Playwright visual smoke runner (`npm run smoke:visual`)
└── package.json
```

---

## Self-Hosting & 1-Click Railway Deploy

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/council-it)

Want to run your own sovereign Council It instance? Click **Deploy on Railway** ([https://railway.com/deploy/council-it](https://railway.com/deploy/council-it)) or follow [docs/self-hosting.md](docs/self-hosting.md) and the Railway blueprint in [docs/railway-template.json](docs/railway-template.json):

* **1-Click Railway Deploy:** Provisions Postgres + `councilit-hub` (Node 22 + `poppler-utils` + `ffmpeg`) with an auto-generated `COUNCIL_MASTER_SECRET`; claim Hub ownership in your browser via the first-run **Owner Bootstrap Wizard** (`https://<your-domain>/`) with zero CLI steps.
* **Multimodal Evidence Library, Follow-Ups & Quality Scoring:** Drop folders or individual files (up to `200` files, `50 MB/file`, `250 MB/council`, `500k` text chars/file) — screenshots (EXIF-stripped; oversized images normalized to `<=3200px`), native PDFs (stored natively without 12-page rasterization and delivered directly to Anthropic, OpenAI, Gemini, OpenRouter, and `claude`/`agy` local Runner CLIs; subject to upstream provider limits), plus War Room HTTPS URL fetches (`25 MB` including images) and `.mp4`/`.webm`/`.mov` video intake (`100 MB`, up to `16` keyframes + opt-in transcript). Attach files via War Room, MCP `council_evidence`, or `councilit attach`, start follow-up councils (**Ask Follow-Up** / `POST /api/councils/:id/follow-up` / `parent_council_id`) that inherit the accepted decision and Evidence Library, recall prior decisions via **Decision Memory**, and score seats post-`Accept` with the async **Cross-Vendor Rubric Judge** (never self-judging).
* **Ambient Surfaces (Mobile PWA, Slack, CLI & GitHub Actions):** Receive **Web Push** alerts when a council needs your steer or reaches `ready_to_accept`, dictate briefs with **1-tap Voice-to-Council**, convene directly from **Slack (`/council`)** with Block Kit acceptance, or run multi-vendor reviews from the **`councilit` CLI** and **GitHub PR Action** ([docs/cli-and-ci.md](docs/cli-and-ci.md)).
* **Single-Key Cloud Mode & 4th-Vendor Hosted Grok:** Configure one `AI_GATEWAY_API_KEY` (Vercel AI Gateway) or `OPENROUTER_API_KEY` (OpenRouter), or direct `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `XAI_API_KEY` (Grok) keys (`direct > vercel_ai_gateway > openrouter` precedence; `$50/day` default Hub spend circuit breaker via `HOSTED_DAILY_SPEND_CAP_USD`).
* **Flexible Auth & 100% Offline Option:** Sign in via scanner-safe **Email Magic Link** (`RESEND_API_KEY`), **Google Sign-In**, or **Owner Token**, or pair a local runner to run 100% offline multi-family Ollama councils with local Chair synthesis at `$0` cloud spend.

---

## Quick Start (Local Development)

```bash
npm install
npm run build
npm run typecheck
npm test
npm run smoke:providers  # optional: verify live direct Anthropic/OpenAI/Gemini/xAI (Grok) keys (add -- --grounding to test live web search; use /settings to smoke-test gateway keys too)
npm run dev:hub
npm run dev:web
# Pair a local runner using a 6-digit code from /settings:
npx -w @councilit/runner councilit-runner pair <6-digit-code> --hub https://<your-hub-domain>
# Run 1-command local diagnostics:
npm run cli -- doctor --workspace personal                              # supports --smoke, --json
npx -w @councilit/runner councilit-runner doctor --workspace personal   # supports --json
```

All secrets (see `.env.example` — single HKDF root `COUNCIL_MASTER_SECRET` or legacy `COUNCIL_OWNER_KEY`/`COUNCIL_RUNNER_SECRET`, `GOOGLE_OAUTH_CLIENT_ID`/`SECRET`, single-key `AI_GATEWAY_API_KEY`/`OPENROUTER_API_KEY` or direct `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`/`GEMINI_API_KEY`/`XAI_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `DEVIN_WEBHOOK_URL`/`SECRET`, optional `RESEND_API_KEY`/`MAGIC_LINK_FROM_ADDRESS`/`RESEND_WEBHOOK_SECRET`, and optional per-workspace `GOOGLE_DOCS_REFRESH_TOKEN_*`) live strictly in gitignored `.env.local` (`chmod 600`) and Railway production environment variables. Never commit secrets to git.

---

## Contributing, Security & License

* **Contributing:** See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).
* **Security:** See [SECURITY.md](SECURITY.md) for vulnerability reporting and security invariants.
* **License:** Released under the [MIT License](LICENSE).
