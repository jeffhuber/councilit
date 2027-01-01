# Contributing to Council It

Thank you for contributing to Council It! Before opening a PR, please read the non-negotiable architectural invariants in [AGENTS.md](AGENTS.md) and the full design specification in [docs/architecture.md](docs/architecture.md).

## Local Development Quickstart

Requires **Node.js 22+** and `npm`:

```bash
npm install
npm run build
npm run typecheck
npm test
```

Run the Hub and War Room PWA locally:

```bash
cp .env.example .env.local   # chmod 600 .env.local; never commit secrets
npm run dev:hub              # http://localhost:8787
npm run dev:web              # Vite dev server
```

## Pull Request Conventions

* **Keep PRs focused and small:** Target `<= 600` changed lines per PR; split larger work into clean sequential slices.
* **Verify before pushing:** Always pass `npm run build`, `npm run typecheck`, and `npm test`, and include regression tests for protocol, auth, or security changes.
* **Preserve architectural invariants:** Protocol state transitions, blind sealing, `Quorate` anti-whitewashing checks, workspace boundaries, and spend caps must remain deterministic Hub code—never delegated to prompts.
* **Keep docs in sync:** Update [docs/architecture.md](docs/architecture.md), [docs/self-hosting.md](docs/self-hosting.md), or `.env.example` whenever changing schemas, env vars, or MCP tool contracts.
* **Never commit secrets or private notes:** Local credentials belong in `.env.local`; deployment-specific resource IDs belong in gitignored `docs/LOCAL_PRODUCTION_NOTES.md`.

## Adding Model Entries

Hosted cloud model pricing, capability flags, and defaults live centrally in `packages/shared/src/models.ts`:

1. Add a frozen `ModelCatalogEntry` to `MODEL_CATALOG` with `id`, `vendor` (`anthropic` | `openai` | `google`), `inUsd`/`outUsd` per 1M tokens, `supportsVision`, `supportsWebGrounding`, and optional `isReasoning` (for xAI / Grok models, add pricing entries to `XAI_MODEL_RATES` in `packages/shared/src/models.ts`).
2. If the model needs gateway slug mapping (e.g., Vercel AI Gateway or OpenRouter), update `resolveGatewayModelSlug()` in `packages/shared/src/models.ts` (consumed by `apps/hub/src/providers/gateway.ts`).
3. Add or update unit coverage in `packages/shared/test/models.test.ts` and `apps/hub/test/gateway-providers.test.ts`.

## Adding Wake Adapters

Outbound seat wake dispatch lives in `apps/hub/src/wakes.ts` (`WakeDispatcher` and `WakeAdapterConfig`):

1. Add workspace-scoped configuration fields to `WakeAdapterConfig` (never share webhook credentials across workspaces) and wire env loading in `apps/hub/src/server.ts` + `.env.example`.
2. Implement the dispatch path inside `WakeDispatcher` with explicit timeouts, idempotency keys, and failure-isolated trace logging (`HandoffTraceEntry`).
3. Ensure the adapter never leaks blind Round 1 peer content or sensitive payloads, and add tests under `apps/hub/test/`.
