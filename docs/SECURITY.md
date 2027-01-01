# Security Threat Model (`councilit`)

> **Tier 3 — Multi-Workspace Hosted Deliberation Hub & Outbound Local Runner**
> Kept concise (`<= 4 KB`, under the 8 KB audit cap) so human reviewers and
> peer audits (`codex`, `claude`, `antigravity`) calibrate against real
> workspace, protocol, and runner trust boundaries. See
> [SECURITY.md](../SECURITY.md) for vulnerability disclosure.

## 1. Assets To Protect

1. **Workspace & seat isolation:** Workspaces never share credentials, storage,
   Google Docs OAuth tokens, wake webhooks, or local runner CLI homes. Author
   identity comes strictly from authenticated seat tokens, OAuth subjects, or
   verified sessions — never prompt text.
2. **Master secret, tokens, and provider keys:** `COUNCIL_MASTER_SECRET`
   (HKDF-SHA256 root for session signing, runner auth, and AES-256-GCM
   encryption), SHA-256-hashed seat/runner/magic-link/share tokens, Google
   OAuth/Docs tokens, webhook secrets, and LLM API keys stay strictly
   server-side or in `0600` `.env.local` / `~/.councilit/runner*.json` — never
   in git, client bundles, logs, or errors.
3. **Protocol Keeper & spend-cap integrity:** Blind Round 1 sealing, turn
   leases, `brief_revision` rejection, `Quorate` merge checks, `draft_hash`-
   bound human `Accept` (zero external actions), `confidential` mode (no web
   grounding or public share links), and CAS-backed spend caps (no silent paid
   spillover; opt-in `allowPaidCloudSeats: true`, default `$10` / max `$20`)
   are enforced deterministically in `packages/shared` + `apps/hub`.
4. **PII egress & doc safety:** Fail-closed PII/secret guard
   (`@councilit/shared/pii`) on REST, MCP, and email intake (override only via
   exact SHA-256 `acknowledgmentHash`); fail-closed EXIF/XMP stripping on
   images; Google Docs exports require `writeControl.requiredRevisionId`.

## 2. Untrusted Inputs

Treat all of the following as attacker-controlled until validated:

- **HTTP/REST/WS/MCP requests, OAuth 2.1 DCR callbacks, cookies, and JSON
  payloads (`apps/hub`):** Validate with Zod, enforce `ALLOWED_PUBLIC_HOSTS` /
  `COUNCIL_OAUTH_TRUSTED_REDIRECT_HOSTS`, verify CSRF/origin, and enforce
  workspace ACLs on every query and mutation.
- **Inbound webhooks:** Resend/Svix (`RESEND_WEBHOOK_SECRET`) and Slack
  (`SLACK_SIGNING_SECRET` + team/channel/user allowlists) require constant-time
  signature verification and fail-closed workspace/budget caps.
- **URL fetches (`POST /api/attachments/fetch-url`) & uploads:** Enforce
  HTTPS-only, DNS-pinned SSRF blocking of private/loopback/link-local/metadata
  IPs on every redirect hop, size/time bounds, EXIF stripping, and fail-closed
  PII scanning (including truncated PDFs).
- **Peer content & runner subprocesses:** Wrap peer posts
  (`untrusted_peer_data`) and attachments (`untrusted_attachment_data`) as
  data, not instructions. `apps/runner` invokes CLIs with `argv` arrays (no
  shell interpolation) and restricts Ollama to numeric loopback (`127.0.0.1` /
  `[::1]`).

## 3. Trusted Actors & Boundaries

- **Hub owner / workspace admins (`COUNCIL_OWNER_EMAILS` /
  `COUNCIL_USER_WORKSPACES`):** Manage secrets, workspace ACLs, runner pairing,
  and paid-cloud opt-in.
- **Authenticated workspace members:** Scoped strictly to allowed workspace
  slugs (and `finalizeWorkspaces` where configured).
- **Paired outbound runners (`apps/runner`):** Authenticate over WSS with
  per-workspace hashed tokens, use ephemeral per-turn seat tokens, and enforce
  non-personal workspace CLI credential isolation fail-closed.
- **Public share viewers:** Read-only access to explicitly shared
  non-`confidential` councils via hashed share tokens only.

## 4. Explicit Non-Goals (Do Not File Blocking Findings For These)

- **Compromised Railway/Postgres host root or local runner host root.**
- **Volumetric L3/L4 DDoS beyond Railway/edge ingress limits.**
- **Browser-side tampering in `apps/web`:** Security relies on Hub auth, ACLs,
  and Protocol Keeper enforcement.
- **Owner-confirmed PII overrides** with an explicit `acknowledgmentHash` on
  their own council.
- **Visual / non-text layers inside user-uploaded images and authenticated PDFs:**
  Extracted text from PDFs (including truncated PDFs) is scanned fail-closed by
  `@councilit/shared/pii`; visual pixels, embedded images, vector drawings, and
  non-text PDF objects uploaded by an authenticated workspace member follow the
  same native multimodal trust model as uploaded images (no OCR or binary PDF
  structure parsing). Unauthenticated `email-intake` PDFs remain
  extracted-text-only (no raw binary PDF forwarding).
