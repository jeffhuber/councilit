# Self-Hosting Council It

Council It is designed to be self-hosted in minutes with zero vendor lock-in. Deploy the Cloud Hub + Postgres once, claim ownership from your browser, and choose any combination of single-key cloud gateways, direct provider keys, Email Magic Link / Google auth, or 100% offline local Ollama councils.

---

## Option 1: 1-Click Railway Deploy (Recommended)

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/council-it)

Click the button above ([https://railway.com/deploy/council-it](https://railway.com/deploy/council-it)) — or use the declarative blueprint in [docs/railway-template.json](railway-template.json) (paired with [Dockerfile](../Dockerfile)) — to provision a two-service Railway project:

1. **Postgres** (Postgres 16 via `ghcr.io/railwayapp-templates/postgres-ssl:16`, or any Railway Postgres 16/18 service, with a persistent volume mounted at `/var/lib/postgresql/data`).
2. **`councilit-hub`** (Node 22 + `poppler-utils` + `ffmpeg` + Hub API + built War Room PWA), automatically wired with:
   * `DATABASE_URL=${{Postgres.DATABASE_URL}}`
   * `PUBLIC_BASE_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}`
   * `COUNCIL_MASTER_SECRET=${{secret(32)}}` (auto-generated HKDF-SHA256 root secret)
   * Health check on `GET /health`

### First-Run Owner Bootstrap Wizard (Zero CLI Steps)

Leave `COUNCIL_OWNER_EMAILS` empty on first deploy to use the interactive browser bootstrap flow:

1. Wait for `https://<your-domain>/health` to return `"ok": true`.
2. Open Railway -> `councilit-hub` -> **Variables** and copy the generated `COUNCIL_MASTER_SECRET`.
3. Visit `https://<your-domain>/` in your browser. The War Room detects `needsBootstrap: true` (`GET /api/bootstrap/status`) and opens the **Owner Bootstrap Wizard**.
4. Paste `COUNCIL_MASTER_SECRET`, enter your email and display name, and click **Claim Hub Ownership** (`POST /api/bootstrap/claim`).
5. The Hub atomically records you as the sole initial admin in Postgres (`hub_bootstrap_state` + `user_workspace_access`), signs you in immediately, and permanently closes bootstrap (`HTTP 409 already_bootstrapped` thereafter).

> **Note:** If you prefer declarative seeding, set `COUNCIL_OWNER_EMAILS=you@example.com` before boot; bootstrap stays disabled once any owner or user access row exists.

---

## Option 2: Single-Key Cloud Providers vs. Direct API Keys

Hosted cloud seats let you convene multi-vendor councils from the browser without running a local machine. Configure **either** a single-key gateway **or** direct provider keys in Railway Variables / `.env.local`:

* **Single-Key Gateways (Fastest Setup):**
  * `AI_GATEWAY_API_KEY` — Routes Anthropic, OpenAI, Gemini, and xAI seats through **Vercel AI Gateway** (`ai-gateway.vercel.sh`).
  * `OPENROUTER_API_KEY` — Routes Anthropic, OpenAI, Gemini, and xAI seats through **OpenRouter** (`openrouter.ai`), including optional live web grounding (`plugins: web`) with automatic HTTP 400 fallback.
* **Direct Provider Keys (Optional Overrides):**
  * `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, and `XAI_API_KEY` (with optional `HOSTED_ANTHROPIC_MODEL`, `HOSTED_OPENAI_MODEL`, `HOSTED_GEMINI_MODEL`, `HOSTED_XAI_MODEL` overrides; setting `XAI_API_KEY` auto-enables Grok as a 4th hosted seat).
  * `HOSTED_DAILY_SPEND_CAP_USD` — Global 24-hour hosted spend circuit breaker (default `$50.00`).

### Precedence & Budget Cap Invariants

* **Deterministic Precedence (per vendor):** `direct > vercel_ai_gateway > openrouter`. Setting one direct key (e.g. `ANTHROPIC_API_KEY`) alongside a gateway key uses direct billing for that vendor and the gateway for the rest. Verify active routing in `/settings` or `GET /api/capabilities` (`hostedProviderSources`).
* **Zero Silent Paid Spillover:** Paid cloud seats require explicit opt-in (`allowPaidCloudSeats: true`) and enforce a hard per-council spend ceiling (default `$10.00`, hard max `$50.00`) backed by CAS-persisted reservations. Local subscription or Ollama seats never silently fall back to paid API keys.
* **Confidentiality Guard:** Live web search grounding is strictly disabled fail-closed whenever `dataClass === 'confidential'`.

---

## Option 3: Authentication

Google Sign-In, Email Magic Link, and first-run Bootstrap issue `HttpOnly`, `SameSite=Lax` signed `ci_session` cookies stored in Postgres; Owner Token authenticates via `Authorization: Bearer`:

1. **Email Magic Link (Zero OAuth Setup):**
   * Set `RESEND_API_KEY` and, if using a custom domain, set `MAIL_FROM_ADDRESS` (or `MAGIC_LINK_FROM_ADDRESS` to override Magic Link sender only; leave unset rather than empty `""` so fallback works).
   * `POST /auth/magic/request` is rate-limited and returns an enumeration-safe response.
   * Links expire after **15 minutes**, are single-use SHA-256 hashed in Postgres, and use a **scanner-safe `GET /auth/magic/verify` -> `POST /auth/magic/verify`** confirmation form (`ci_magic_verify` cookie) so corporate email link scanners cannot consume tokens before the user clicks.
2. **Google Sign-In OAuth:**
   * Create a Google OAuth 2.0 Web Client with authorized redirect URI `https://<your-domain>/auth/google/callback` and set `GOOGLE_OAUTH_CLIENT_ID` + `GOOGLE_OAUTH_CLIENT_SECRET`.
3. **Owner Token (Recovery / Automation):**
   * Sign in with the Owner Token derived from `COUNCIL_MASTER_SECRET` (or legacy `COUNCIL_OWNER_KEY`) sent via `Authorization: Bearer`.
   * Create custom workspaces (`POST /api/admin/workspaces`) and invite, update, or immediately revoke team members per workspace live from **People & Workspace Access** (`/api/admin/users`).

---

## Option 4: 100% Offline Local Ollama Councils (`$0` Cloud Spend)

Run full multi-model Blind Round 1 -> Chair Synthesis -> Round 2 Critique -> Revised Draft councils with zero cloud LLM API calls (`$0` cloud spend). Pair the runner with your Railway Hub for zero-spend local inference, or run both the Hub + Postgres locally via Docker (Option 5) for a completely air-gapped setup:

1. **Pull 2+ distinct local model families** so multi-family diversity quorum (`>= 2` families) passes without `degraded` status:
   ```bash
   ollama pull qwen2.5:14b
   ollama pull llama3.3:70b
   ollama pull gemma3:27b   # optional dedicated local Chair family
   ```
2. **Enforce numeric loopback in `.env.local`** (the runner rejects non-loopback hosts and fails closed on remote/cloud-routed Ollama tags via `/api/show`):
   ```bash
   COUNCIL_OLLAMA_HOST=http://127.0.0.1:11434
   COUNCIL_OLLAMA_MODEL=qwen2.5:14b
   ```
3. **Pair and start the runner via 6-digit code:** Open `https://<your-domain>/settings`, click **Generate Pairing Code**, then pair and start the runner on your Mac/Linux host:
   ```bash
   npm install && npm run build
   npx -w @councilit/runner councilit-runner pair <6-digit-code> --hub https://<your-domain>
   ./scripts/start-runner.sh   # or install persistently on macOS: ./scripts/install-runner-launchd.sh
   ```
4. **Convene offline:** In the War Room composer, select the **100% Offline Ollama** preset, pick a local Ollama seat as **Chair**, and keep `allowPaidCloudSeats` off (`$0` spend). The Hub dispatches Blind Round 1, Critique, and local Chair `synthesizing`/`revising` turns over WSS using ephemeral single-use `council:chair` turn tokens.

---

## Option 5: Docker / Self-Managed Postgres

Build and run the production container against any Postgres 16+ database (migrations run automatically on startup). Generate `COUNCIL_MASTER_SECRET` **once** and persist it (e.g. in your secret manager or `.env.local`) so sessions, runner keys, and encrypted integrations survive container restarts:

```bash
docker build -t councilit-hub .

# Generate once and save securely (also pasted into the first-run Owner Bootstrap Wizard):
export COUNCIL_MASTER_SECRET="$(openssl rand -hex 32)"

docker run -d --name councilit-hub --restart unless-stopped \
  -p 8787:8787 \
  -e NODE_ENV=production \
  -e PORT=8787 \
  -e DATABASE_URL="postgres://user:pass@postgres-host:5432/councilit" \
  -e PUBLIC_BASE_URL="https://council.example.com" \
  -e COUNCIL_MASTER_SECRET="$COUNCIL_MASTER_SECRET" \
  councilit-hub
```

Pass additional `-e` flags (such as `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY`, or `RESEND_API_KEY`) only for integrations you enable. Verify readiness with `curl -fsS https://council.example.com/health` (`"ok": true`), then open `https://council.example.com/` to finish the Owner Bootstrap Wizard.

---

## Rotating `COUNCIL_MASTER_SECRET` (Zero-Downtime)

Use `COUNCIL_MASTER_SECRET_PREVIOUS` for planned key rotation without logging users out, dropping legacy HKDF-authenticated runners, or breaking encrypted Google Docs refresh tokens (if your master secret is suspected compromised, skip `COUNCIL_MASTER_SECRET_PREVIOUS` and replace `COUNCIL_MASTER_SECRET` directly to invalidate old keys immediately):

1. **Deploy with dual keys:** Copy your current `COUNCIL_MASTER_SECRET` into `COUNCIL_MASTER_SECRET_PREVIOUS`, set `COUNCIL_MASTER_SECRET` to a new high-entropy secret (`openssl rand -hex 32`), and redeploy the Hub. (For multi-replica rolling deployments, first roll out the new secret in `COUNCIL_MASTER_SECRET_PREVIOUS` across all replicas before promoting it to `COUNCIL_MASTER_SECRET` so older replicas can verify newly signed sessions during rollover.) New sessions, HKDF keys, and encrypted writes use the new `COUNCIL_MASTER_SECRET`, while existing sessions, old derived owner/runner keys, and stored Google Docs refresh tokens continue verifying/decrypting via `COUNCIL_MASTER_SECRET_PREVIOUS` (first-run bootstrap rejects `COUNCIL_MASTER_SECRET_PREVIOUS`).
2. **Roll over active clients & stored tokens:** Let active browser sessions expire or re-authenticate (up to 7 days), update any automation or unpaired runner using HKDF-derived keys (paired `ci_runner_*` tokens do not depend on `COUNCIL_MASTER_SECRET`), and re-authorize any OAuth-backed Google Docs workspace by visiting `/auth/google/docs/start?workspace=<workspace>` (overwrites the encrypted refresh token in place without disconnecting; alternatively click **Disconnect** then **Connect Google Docs** in **Settings**).
3. **Retire the old secret:** Remove `COUNCIL_MASTER_SECRET_PREVIOUS` and redeploy. Any remaining sessions, old HKDF-derived keys, or unrotated Google Docs tokens encrypted under the old secret are immediately rejected.

## Backing Up & Restoring Postgres (Hobby / Self-Hosted)

Railway native volume backups and schedules require a Railway **Pro** workspace. On Railway **Hobby** or self-hosted Postgres deployments, take periodic logical backups with `pg_dump` (custom compressed format preserves binary `council_files` attachments and schema migrations losslessly):

```bash
# 1. Create a timestamped compressed logical backup outside your git repo with 0700/0600 permissions.
# Supply credentials via libpq env vars (PGHOST, PGPORT, PGUSER, PGDATABASE, PGPASSWORD) or a 0600 ~/.pgpass
# so database passwords never appear in process arguments.
(umask 077 && mkdir -p "$HOME/councilit-backups" && chmod 700 "$HOME/councilit-backups" && \
  pg_dump -Fc --no-owner --no-privileges \
    -f "$HOME/councilit-backups/councilit-$(date -u +%Y%m%dT%H%M%SZ).dump")

# 2. Restore into a fresh, empty target Postgres database (set target PGHOST/PGPORT/PGUSER/PGDATABASE/PGPASSWORD;
# never point at a live production DB)
pg_restore --no-owner --no-privileges --single-transaction --exit-on-error \
  --dbname="${PGDATABASE:?Set PGDATABASE (and PGHOST/PGPORT/PGUSER/PGPASSWORD) to a fresh empty Postgres database}" \
  "$HOME/councilit-backups/councilit-YYYYMMDDTHHMMSSZ.dump"
```

`PostgresCouncilStore.init()` is idempotent on restored databases (`schema_migrations` tracks applied versions through `017_m13_global_leaderboard_opt_in`). Keep `COUNCIL_MASTER_SECRET` (and `COUNCIL_MASTER_SECRET_PREVIOUS` if a key rotation was in progress when the dump was taken) backed up **separately** in your password or secrets manager — never stored next to the `.dump` files — so encrypted `workspace_google_docs_auth` tokens remain decryptable after restore.
