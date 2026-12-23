# Code Mower Agent Rules

Single canonical ruleset managed by Code Mower. Point `AGENTS.md` / `CLAUDE.md` here: `See .code-mower/AGENT_RULES.md for Code Mower provenance, preflight, and PR conventions.`

- **Policy profile:** `solo` (blocking severities: `P0/P1`)
- **PR size target:** `<= 600` changed lines per PR
- **Builder vendor:** always substitute `<vendor>` with your own active agent vendor (e.g. `claude`, `codex`, `cursor`, `devin`).

## Provenance and Cross-Vendor Review
- End every agent-authored commit with a blank line and trailer `CODE_MOWER_BUILDER:<vendor>`, substituting your own active vendor identity (works on any branch name; enforced by PR-side author-exclusion).
- Preserve builder trailers when amending, rebasing, or squashing commits.
- Never self-audit your own PR, and never strip or mislabel builder provenance to bypass independent cross-vendor review.
- Local preflight is advisory only; it does not replace revision-bound peer audits or `code-mower/gate`.

## Pre-Push Preflight and Focused Checks
- Commit changes, then run `code-mower preflight --builder <vendor>` (using your own active vendor) before every push (including fix rounds; pass `--base <target-ref>` for non-default targets).
- Fix blocking findings and rerun preflight on the updated commit; if preflight cannot run, report the blocker instead of self-auditing.
- Run focused local tests and linters for the changed files before pushing.

## PR Size and Implementation Discipline
- Keep each PR at `<= 600` changed lines whenever practical; split larger work into sequential stacked PRs.
- Do not hand-roll complex parsers; prefer standard library modules or existing repository helpers.

## Repository-Level Workflow Upgrades
- Follow `docs/upgrade-existing-repo.md` (and inspect drift with `code-mower migration setup-drift`) in a single repository-level upgrade PR; never open duplicate per-agent PRs for workflow or rules upgrades.
- Review staged workflow diffs and validate regenerated workflows with `actionlint` before merging.
