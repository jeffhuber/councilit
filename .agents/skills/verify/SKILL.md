---
name: verify
description: Fast, deterministic pre-push verification checklist for jeffhuber/councilit.
---

# Verify (`jeffhuber/councilit`)

Run these checks before every commit/push. Fix every failure at the root cause.

## 1. Fast Gate
Matches `.github/workflows/ci.yml` (Node 22+):
```bash
npm run build
npm run typecheck
npm test
```

## 2. Real End-to-End Proof
- **Focused workspace iteration:**
  ```bash
  npm run test -w @councilit/shared
  npm run test -w @councilit/hub
  npm run test -w @councilit/web
  npm run build -w @councilit/runner
  ```
- **Live provider smoke (opt-in only, requires configured provider keys — never invoke silently with paid keys unless requested):**
  ```bash
  npm run smoke:providers
  ```
- **Always before push (after committing with `CODE_MOWER_BUILDER:<vendor>`):**
  ```bash
  code-mower preflight --builder <vendor>  # pass --base <target-ref> for non-default base branches
  ```

## 3. Anti-Shortcuts
- Never claim build, typecheck, tests, or `preflight` passed without running them on the exact `HEAD` commit.
- Never bypass Protocol Keeper invariants (blind Round 1 sealing, `brief_revision`, `Quorate`, `draft_hash`-bound `Accept`, workspace isolation, or spend caps) or commit `.env.local` / `docs/LOCAL_PRODUCTION_NOTES.md`.
- Never self-audit your own PR or strip/alter `CODE_MOWER_BUILDER:<vendor>`.

## 4. Edge-Case Pass
Check touched code against [docs/SECURITY.md](../../../docs/SECURITY.md):
- Verify fail-closed PII/secret scanning, EXIF stripping, DNS-pinned SSRF checks, constant-time webhook/OAuth verification, workspace ACL scoping, and `requiredRevisionId` on Google Docs exports.
- Keep PRs `<= 600` changed lines (`<= 450` target on Round 1) and `<= 15` files.
