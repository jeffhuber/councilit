# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via **GitHub Security Advisories** (`Security` -> `Advisories` -> `Report a vulnerability` on this repository). Include:

* Affected component (`packages/shared`, `apps/hub`, `apps/web`, `apps/runner`) and commit/version.
* Reproduction steps or a minimal proof of concept.
* Estimated impact (e.g., workspace boundary bypass, credential exposure, SSRF, prompt-injection escalation).

We aim to acknowledge reports within **48 hours** and coordinate remediation before public disclosure.

## Supported Versions

Security fixes are applied to the latest commit on `main` and the latest tagged release.

## Security Architecture Summary

Council It enforces defense-in-depth deterministically in Hub code—never via LLM prompts:

* **Fail-Closed Secret & PII Guard (`@councilit/shared/pii`):** Scans council briefs, merged project defaults, steering messages, filenames, and attachments (including truncated-PDF fail-closed checks) on REST, MCP, and inbound email intake, requiring an exact SHA-256 `acknowledgmentHash` to override.
* **Image Metadata & EXIF Stripping:** Fails closed while stripping JPEG EXIF/APP segments, PNG `eXIf`/text chunks, and WebP EXIF/XMP metadata before storing or sending images to model providers.
* **DNS-Pinned SSRF Protection:** URL evidence fetching (`POST /api/attachments/fetch-url`) enforces HTTPS-only URLs, resolves and pins DNS against private/loopback/link-local/metadata IP ranges on every hop, and bounds payload size and timeouts.
* **Google Docs Single-Writer Safety:** Export uses workspace-isolated encrypted OAuth tokens and enforces `writeControl.requiredRevisionId` so manual edits trigger `HTTP 409` conflicts instead of overwrites.
* **Single HKDF Master Secret:** `COUNCIL_MASTER_SECRET` derives domain-separated keys via HKDF-SHA256 for session signing, per-workspace runner auth, and AES-256-GCM integration encryption. Per-seat tokens, runner tokens, magic-link tokens, and share tokens are stored SHA-256 hashed.
* **Workspace Isolation & Zero Silent Paid Spillover:** Workspaces never share credentials, storage, webhooks, or OAuth tokens. Local subscription and loopback-only Ollama seats never silently fall back to paid APIs; hosted cloud seats require explicit `allowPaidCloudSeats: true` opt-in and a hard per-council CAS-backed spend cap (default `$10.00`, hard max `$20.00`).
* **Prompt-Injection Framing & Confidentiality:** Peer posts and attachments are wrapped as untrusted data (`untrusted_peer_data` / `untrusted_attachment_data`), `confidential` councils disable live web search grounding and public share links fail-closed, and human `Accept` binds strictly to `draft_hash` with zero external actions.
