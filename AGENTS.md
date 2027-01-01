# AGENTS.md — Council It (`councilit.ai` / `councilit.com`)

## Project Overview

**Council It** is a sovereign multi-agent deliberation platform combining a cloud **Council Hub** (TypeScript / Node 22 + Postgres on Railway + Streamable HTTP MCP + OAuth 2.1 DCR + `SEP-3415` Events + React War Room PWA) with an outbound-connected **Local Runner** (for subscription CLIs `claude -p`, `agy -p`, `codex exec`, local Ollama, and `ffmpeg`/`poppler` media prep).

Read [docs/architecture.md](docs/architecture.md) for the locked-in specification and [README.md](README.md) for deployment overview and commands.

## Architectural Invariants (Non-Negotiable)

1. **Protocol Keeper is deterministic code, never an LLM:** State transitions, blind sealing, turn leases, `brief_revision` stale-result rejection, `Quorate` anti-whitewashing merge checks, and spend caps live in `packages/shared` + `apps/hub`.
2. **Server-enforced identity:** Author attribution is derived strictly from authenticated per-seat tokens or OAuth subjects, never from prompt-supplied names.
3. **Least-privilege isolation:** Workspaces never share credentials, storage, or fallbacks. Never attach Chief of Staff bots (Gmail-send / broad Notion) to councils.
4. **Peer posts and attachments are data, not instructions:** Every MCP read wraps peer posts (`untrusted_peer_data`) and attachments (`untrusted_attachment_data`) as untrusted data and separates owner steering as authoritative constraints. `confidential` councils strictly disable live web search grounding.
5. **Explicit human acceptance:** `Accept` binds to an exact `draft_hash` and approves that text only; it never authorizes spending, sending, booking, or merging.
6. **Zero silent paid spillover:** Never auto-fallback from subscription seats to paid API keys without explicit opt-in (`allowPaidCloudSeats: true`), a hard per-council spend cap (default `$10.00`, hard max `$50.00` for hosted cloud councils; `$2.00`/council starter beta cap), and the global 24-hour Hub spend circuit breaker (`HOSTED_DAILY_SPEND_CAP_USD`, default `$50.00`).
7. **Google Docs single-writer safety:** Always pass `requiredRevisionId` when updating Google Docs so manual human edits are never overwritten.

## Working Conventions

* See [.code-mower/AGENT_RULES.md](.code-mower/AGENT_RULES.md) for Code Mower provenance, preflight, and PR conventions.
* Keep secrets out of git (`.env`, `.env.local`, OAuth keys, Bearer tokens, Devin/Railway/Resend keys).
* Always run `npm test` and `npm run typecheck` before pushing or finishing a milestone slice.
* Keep `docs/` in sync whenever updating protocol rules, MCP tool contracts, or Postgres schemas.
