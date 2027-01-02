# CLI Front-Door (`councilit`) & GitHub PR Review Action

## CLI Usage

```bash
export COUNCIL_HUB_URL="https://councilit.ai"
export COUNCIL_API_TOKEN="<your-token>" # or COUNCIL_OWNER_KEY with explicit --hub/COUNCIL_HUB_URL
npm run cli -- --help                   # or `npx -w @councilit/hub councilit --help` after `npm run build`
```

- Refuses insecure `http://` for non-loopback hosts unless `--allow-insecure-http` is passed, and refuses sending `COUNCIL_OWNER_KEY` to the default public hub without an explicit hub URL.
- Zero silent paid spillover: `start` defaults to `allowPaidCloudSeats: false` (`push_runner`); opt in with `--paid` (defaults `--budget` to `$10.00`, capped at `$50.00`).
- HTTP 422 `sensitive_data_detected` fails closed (exit `2`) without auto-bypassing; `accept` requires explicit `--hash <draftHash>`.

```bash
councilit start "Compare Postgres vs ClickHouse for 10M events/day" --title "Analytics" --workspace personal --depth thorough --web --wait
councilit start "Review this patch for security risks" --category code_review --attach ./changes.diff --wait --json
councilit start "Design the front gate replacement" --depth thorough --web --paid --defer
councilit attach CI-123456 ./site-photos ./contractor-bids.pdf --git-root ./gate-repo --tier required --launch
councilit start "Audit OAuth token rotation" --paid --budget 5 --wait
councilit status CI-123456 [--json]
councilit steer CI-123456 "Require EU residency and < $500/mo."
councilit accept CI-123456 --hash sha256:abcdef123456
councilit export CI-123456 --format md|pdf|html [--mode executive|dossier] [--out ./brief.pdf]
councilit doctor [--workspace personal] [--smoke] [--json]
```

## Local Diagnostics (`doctor`)

- **`councilit doctor [--workspace personal] [--smoke] [--json]`:** Verifies Node.js `>= 22`, Hub `/health` & version parity (`hubVersion` / `X-Council-It-Version`), OAuth 2.1 metadata, authenticated workspace capabilities, local CLI binaries (`claude`, `agy`, `codex`) & loopback Ollama, and optional live hosted-provider smoke tests (`--smoke`).
- **`councilit-runner doctor [--workspace personal] [--json]`:** Run via `npx -w @councilit/runner councilit-runner doctor --workspace personal` to check paired runner config & file permissions, Hub `/health` version drift, live `/ws/runner` (`X-Runner-Probe: 1`) authentication, canonical workspace credential isolation, local CLIs, and loopback Ollama readiness.

## Reusable GitHub PR Review Action

```yaml
name: Council It PR Review
on:
  pull_request:
    types: [opened, ready_for_review]
permissions: { contents: read, pull-requests: write }
jobs:
  council-review:
    runs-on: ubuntu-latest
    steps:
      - uses: jeffhuber/councilit/.github/actions/council-review@v0.5.0 # or pin a full commit SHA
        with:
          hub-url: https://councilit.ai
          api-token: ${{ secrets.COUNCIL_API_TOKEN }}
          workspace: personal
          depth: quick
          allow-paid: 'false'
          budget-cap: '5'
          max-diff-chars: '24000'
```

Inputs are passed via `env:` only (no inline `${{ inputs.* }}` shell interpolation), PR diffs are attached as `text/plain` in `<untrusted_pr_diff>` framing bound to `pull_request.head.sha`, and `hub-url` enforces `https://`.
