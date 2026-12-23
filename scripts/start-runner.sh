#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.hermes/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
set -a
source "$ROOT_DIR/.env.local"
set +a
for _seat_var in $(compgen -v SEAT_TOKEN_ || true); do
  unset "$_seat_var"
done
exec node "$ROOT_DIR/apps/runner/dist/index.js"
