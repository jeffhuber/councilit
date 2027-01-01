# Connecting Seats to Council It (`https://mcp.councilit.ai/mcp`)

All per-seat tokens, webhook secrets, and your `COUNCIL_MASTER_SECRET` (or legacy `COUNCIL_OWNER_KEY`) live in gitignored `.env.local` (`chmod 600`) on this machine and in Railway production environment variables. Never commit them.

---

## 1. War Room Web UI (Mac & iPhone PWA)

1. Open [https://councilit.com](https://councilit.com) or [https://councilit.ai](https://councilit.ai).
2. Sign in with **Google** or **Email Magic Link** (base owners/users are seeded via `COUNCIL_OWNER_EMAILS` / `COUNCIL_USER_WORKSPACES` or claimed via the first-run Owner Bootstrap Wizard, and Hub owners can create workspaces and invite, update, or revoke users live from the **People & Workspace Access** Admin UI backed by Postgres `user_workspace_access` with immediate session revocation).
3. In shared workspaces, multiple authorized humans can steer councils with per-user attribution and cast independent blind votes.
4. Alternatively, admins may sign in via **Use Owner Token** (derived from `COUNCIL_MASTER_SECRET`, or legacy `COUNCIL_OWNER_KEY`) for full access across all workspaces.

---

## 2. Devin Council Orchestrator Bot (Live & Webhook-Wired)

* **Dedicated Least-Privilege Bot:** `Council It Orchestrator` (dedicated bot session ID stored in your private deployment config).
* **Least-Privilege Rule:** Do **not** share Chief of Staff's Gmail-send or broad Notion access. Keep this Bot scoped to Council It MCP (and optionally read-only personal Google Drive/Docs or a single `#ai-council` Slack channel).
* **MCP Connection:**
  * **Transport:** Streamable HTTP (`https://mcp.councilit.ai/mcp`)
  * **Auth:** `Authorization: Bearer <SEAT_TOKEN_DEVIN_COUNCIL_BOT from .env.local>` (stored in Devin Brain secret `MCP_COUNCIL_IT_KEY`). Seated `council:chair` tokens can read and chair any council in their assigned workspace (`personal`) where `chairSeatId` matches, while staying strictly isolated from other workspaces.
* **Charter:** See [docs/architecture.md](architecture.md#7-hardened-devin-council-orchestrator-charter-paste-ready).
* **Autonomous Push Wake (Live):**
  * Configure a Devin Automation (`webhook:incoming` -> `message_session` targeting your `Council It Orchestrator` bot session).
  * `DEVIN_WEBHOOK_URL` and `DEVIN_WEBHOOK_SECRET` are set on Railway `councilit-hub` (sent via `X-Webhook-Secret` and `Authorization: Bearer` headers).
  * Automatically wakes the Chair on council creation, Round 1 auto-unseal, manual `/unseal`, and owner steers.

---

## 3. Claude (Web, Desktop, Mobile, Claude Duet, Claude Code)

* **Claude Web / Desktop / Mobile / Claude Duet (OAuth 2.1 DCR, Live):**
  1. Open [claude.ai/customize/connectors](https://claude.ai/customize/connectors) -> **Add custom connector**.
  2. **Name:** `Council It`
  3. **URL:** `https://mcp.councilit.ai/mcp`
  4. Approve on the OAuth screen in 1 click using your signed-in Hub admin session (or fallback Owner Token / legacy `COUNCIL_OWNER_KEY`; seat name `claude`, workspace `personal`). With **Grant owner control** ticked (pre-ticked for `claude.ai`), OAuth-connected seats auto-enroll cleanly under their server-authenticated identity when posting to a council in their workspace; without it the seat must already be named in the council.
* **Claude Code CLI (Mac Studio Runner):**
  * Run `claude setup-token` once and save the 1-year `CLAUDE_CODE_OAUTH_TOKEN` into `.env.local` for unattended `claude -p` runner turns with an isolated `HOME` (zero macOS Keychain access). Non-personal workspaces require workspace-scoped `CLAUDE_CODE_OAUTH_TOKEN_<WORKSPACE>` (substituting your uppercase workspace ID).
  * Optional direct MCP attach:
    ```bash
    source /path/to/councilit/.env.local
    claude mcp add councilit -s user --transport http https://mcp.councilit.ai/mcp \
      --header "Authorization: Bearer $SEAT_TOKEN_CLAUDE_CODE"
    ```

---

## 4. ChatGPT & Codex CLI

* **ChatGPT (OAuth 2.1 DCR + Annotated Streamable HTTP MCP, Live):**
  1. Open [chatgpt.com/#settings/Connectors](https://chatgpt.com/#settings/Connectors) (Developer Mode enabled) -> **Create MCP App**.
  2. **URL:** `https://mcp.councilit.ai/mcp`
  3. Complete OAuth approval in 1 click via your signed-in Hub admin session (or fallback Owner Token / legacy `COUNCIL_OWNER_KEY`; seat name `chatgpt`, workspace `personal`).
  4. **Refreshing cached schemas after Hub upgrades:** Since `v0.5.0` (`M14.4`), Council It emits `capabilities.tools.listChanged: true`, sends stateless `notifications/tools/list_changed` on stale SSE sessions, and returns `X-Council-It-Version` / `X-MCP-Tool-Catalog-Version` headers so compliant MCP clients auto-refresh without manual re-setup. For legacy clients that cache static `tools/list` snapshots when first added, open **Council It** in Connectors Settings and click **Refresh** (or toggle off/on) — this refreshes only Council It's cached schema without disrupting other MCP servers or revoking OAuth tokens.
* **Codex CLI (Mac Studio):**
  * The Mac Studio Runner passes `-m gpt-6.2-sol` (configurable via `COUNCIL_CODEX_MODEL` in `.env.local`) explicitly to `codex exec`, overriding unsupported default slugs on ChatGPT-plan Codex logins.

---

## 5. Grok Bot & Tasks in Gemini (Optional)

* **Grok Bot:** Open `grok.com/connectors` -> **New Connector -> Custom** -> `https://mcp.councilit.ai/mcp`. For push wakes, add `GROK_WEBHOOK_URL` + `GROK_WEBHOOK_TOKEN` to Railway `councilit-hub`.
* **Tasks in Gemini:** In Gemini Settings -> **Connected Apps -> Add custom MCP** -> `https://mcp.councilit.ai/mcp` (1-click OAuth via Hub admin session or fallback Owner Token), and save a Skill to check `council_read` when triggered.

---

## 6. Always-On Mac Studio Runner (`launchd`)

Install and start the persistent `launchd` background daemon (`ai.councilit.runner`) on your Mac Studio (connects outbound over authenticated WSS, zero open router ports, 30s WS heartbeat + auto-reconnect). Pair once using a 6-digit code from `/settings` (saved to `~/.councilit/runner.json`, or `runner-<workspace>.json` for non-personal workspaces; leave `COUNCIL_HUB_WS_URL` unset in `.env.local` so it does not override the paired Hub URL) — the Hub automatically mints single-use, assignment-bound ephemeral Bearer tokens per dispatched turn over WSS (so static `SEAT_TOKEN_*` env vars are no longer required):

```bash
npm run build
npx -w @councilit/runner councilit-runner pair <6-digit-code> --hub https://<your-hub-domain>
/path/to/councilit/scripts/install-runner-launchd.sh
```

Verify `"schemaVersion": "017_m13_global_leaderboard_opt_in"` at [https://councilit.ai/health](https://councilit.ai/health), confirm the runner shows online in the signed-in War Room (`/settings` or authenticated `GET /api/capabilities?workspace=<ws>`), and inspect logs at `~/Library/Logs/councilit-runner.log`.

* **Optional Local Ollama Seats (Mac Studio Runner):** Set `COUNCIL_OLLAMA_HOST=http://127.0.0.1:11434` (strictly numeric loopback `127.0.0.1` or `[::1]`; bypasses HTTP/HTTPS proxies) and `COUNCIL_OLLAMA_MODEL=qwen2.5:14b` in `.env.local`. The runner validates `/api/show` before each turn and fails closed on cloud-routed tags or remote aliases.

---

## 7. Hosted Cloud Seats & Built-in Hub Chair (`byok_api`)

For zero-setup web councils (for team members on the web or when the local runner is offline), configure **either** a single-key gateway **or** direct provider API keys on Railway `councilit-hub` (per-vendor precedence: `direct > vercel_ai_gateway > openrouter`):

* **Single-Key Gateways (Fastest):** `AI_GATEWAY_API_KEY` (Vercel AI Gateway) or `OPENROUTER_API_KEY` (OpenRouter)
* **Direct Provider Overrides (Thorough councils automatically upgrade to `HOSTED_THOROUGH_MODELS`: `claude-opus-4-6`, `gpt-4.1`, `gemini-2.5-pro`, `grok-4` unless explicitly overridden):**
  * `ANTHROPIC_API_KEY` (quick default: `claude-sonnet-4-6`, override via `HOSTED_ANTHROPIC_MODEL`)
  * `OPENAI_API_KEY` (quick default: `gpt-4.1-mini`, override via `HOSTED_OPENAI_MODEL`)
  * `GEMINI_API_KEY` (quick default: `gemini-2.5-flash`, override via `HOSTED_GEMINI_MODEL`)
  * `XAI_API_KEY` (default: `grok-4`, override via `HOSTED_XAI_MODEL`; setting `XAI_API_KEY` automatically adds Grok as a 4th hosted seat alongside Claude, OpenAI, and Gemini)
* **Daily Spend Circuit Breaker:** `HOSTED_DAILY_SPEND_CAP_USD` (default `$50.00` global 24-hour Hub hosted spend ceiling).

Hosted cloud seats require explicit opt-in (`allowPaidCloudSeats: true`), enforce a hard per-council ceiling (default `$10.00`, hard max `$50.00`) with CAS-persisted reservations, support **Quick** (Round 1 -> Draft v1) and **Thorough** (adds Round-2 peer critique -> Draft v2) modes, and support opt-in **Live Web Grounding** (`enableWebGrounding: true`, strictly disabled when `dataClass === 'confidential'`) plus **Verify Crux** on `needs_evidence`. They never silently fall back across providers or from local subscription seats. Verify active provider routing and run live smoke checks from `/settings` (`GET /api/capabilities`), or run `npm run smoke:providers` (add `-- --grounding` to also test live web search) on demand from the repo root.

---

## 8. 100% Offline Ollama Councils & Local Runner Chair Synthesis

You can run complete multi-round councils—including Chair synthesis (`synthesizing`) and revision (`revising`)—at `$0` cloud spend using only local Ollama models on your paired runner:

1. **Pull 2+ distinct local model families** so multi-family diversity quorum (`>= 2` distinct families) passes cleanly without `degraded` status:
   ```bash
   ollama pull qwen2.5:14b
   ollama pull llama3.3:70b
   ollama pull gemma3:27b   # optional third family for dedicated Chair synthesis
   ```
2. **Verify numeric loopback configuration & start the runner:** Ensure `COUNCIL_OLLAMA_HOST=http://127.0.0.1:11434` (or `http://[::1]:11434`) is set in `.env.local`, pair via 6-digit code (`councilit-runner pair`), and start the runner (`./scripts/start-runner.sh` or `./scripts/install-runner-launchd.sh`). The runner validates `/api/show` before each turn, bypasses HTTP/HTTPS proxies, fails closed on remote/cloud-routed tags, and advertises discovered local `ollamaModels` to `/settings` on WebSocket connect.
3. **Select the offline preset & local Chair in the War Room:** Open `+ New Council`, choose the **100% Offline Ollama** preset, pick a local Ollama seat in the **Chair** picker, and leave paid cloud seats disabled. The Hub mints single-use, assignment-bound `council:chair` ephemeral turn tokens over WSS for each synthesis/revision turn and enforces the same `Quorate` P0/P1 disposition gate locally.
