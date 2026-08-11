# Browser RUM (client-side telemetry)

**Date:** 2026-08-11
**Status:** implemented
**Related work:**
- `.ai/specs/2026-04-29-telemetry-and-otel.md` — the server-side telemetry package this builds on; it explicitly listed "Browser/RUM telemetry and customer-portal frontend telemetry" as out of scope.
- Field-proven in a downstream deployment as an app-level module, upstreamed here as a first-class capability of `@open-mercato/telemetry`.

## TLDR

Opt-in client-side telemetry for the backoffice: the OpenTelemetry web SDK records document-load, fetch, and user-interaction spans in the browser and exports them through a same-origin, authenticated, rate-limited proxy that forwards to the already-configured OTLP collector. Browser spans stitch to server spans via the existing `x-original-traceparent` backup-header pattern. Off by default (`TELEMETRY_BROWSER_ENABLED`), zero client-bundle cost while off, and the collector credential never reaches the browser.

## Overview / Problem Statement

Server traces can only prove where the time *isn't*. A real incident that motivated the downstream original: an order-detail API answered in 48 ms while the browser waited ~39 s before even sending the request — bundle download, hydration, and click-handler stalls are invisible to every server span. Without client-side spans there is no way to attribute "the page feels slow" to network, bundle, hydration, or backend.

Two constraints shape the design:

1. The browser cannot (and must not) talk to the OTLP collector directly — the endpoint typically sits in-cluster or behind auth, and `OTEL_EXPORTER_OTLP_HEADERS` is a credential.
2. Telemetry must never degrade the app it measures: no SDK bytes in the critical path, no user-facing failure surface, no retry storms.

## Proposed Solution & Architecture

Three pieces, all owned by `packages/telemetry`:

1. **`@open-mercato/telemetry/browser`** — the package's only client-safe entry (`src/browser/`).
   - `resolveBrowserTelemetryConfig()` (server-side, request-time): returns a `BrowserTelemetryConfig` or `null`. Off unless `TELEMETRY_BROWSER_ENABLED` is truthy **and** `isTelemetryBackendEnabled()` **and** an OTLP endpoint resolves. Deliberately not `NEXT_PUBLIC_*` so toggling needs no rebuild (the backend layout is `force-dynamic`).
   - `<BrowserTelemetry config={...} />` (`'use client'`): boots the OTel web SDK once per page load via dynamic `import()` — the SDK never enters the critical bundle path and a `null` config never requests the chunk. Instruments document-load, fetch (including the `__omOriginalFetch` wrapper installed by `@open-mercato/ui`'s api utils — see the "fetch-patch dance" comment in `BrowserTelemetry.tsx`), and user interactions. Every failure is swallowed. Flushes pending spans on `visibilitychange: hidden` so abandoned slow pages still export.
   - Injects `traceparent` plus the `x-original-traceparent` backup header (shared constants in `src/trace-headers.ts`, also used by the server propagator in `provider/otlp-provider.ts`), which stitches browser spans to server spans without setting `TELEMETRY_TRUST_INBOUND_TRACE=true` globally.
2. **The `telemetry` module** (`packages/telemetry/src/modules/telemetry/`), enabled via `{ id: 'telemetry', from: '@open-mercato/telemetry' }` — owns the same-origin OTLP/HTTP proxy (see API Contracts).
3. **Host wiring** (mirrored in `apps/mercato` and `packages/create-app/template` per the Template Sync Checklist, item 15): the backend layout resolves the config server-side and renders `<BrowserTelemetry />`; `modules.ts` enables the module; `.env.example` documents the `TELEMETRY_BROWSER_*` block; `mercato telemetry init` (CLI) embeds the same block for pre-telemetry app adoption.

### Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `TELEMETRY_BROWSER_ENABLED` | `false` | Master opt-in; requires an active `TELEMETRY_BACKEND` + OTLP endpoint |
| `TELEMETRY_BROWSER_SAMPLING_RATIO` | `1.0` | Root sampling ratio, clamped to 0–1 |
| `TELEMETRY_BROWSER_SERVICE_NAME` | `<OTEL_SERVICE_NAME>-browser` | Separate service so RUM latency does not distort server charts |

`deployment.environment` is derived from `OTEL_RESOURCE_ATTRIBUTES` (plain attribute name, matching existing server spans).

## Data Models

None. No entities, no migrations, no persisted state. Span batches pass through the proxy without being stored; browser resource attributes are limited to service name, deployment environment, and `user_agent.original`.

## API Contracts

`POST /api/telemetry/browser-traces` (module API route, additive — no existing contract surface changes):

- **Auth:** `requireAuth: true`, no feature grant (sending a span is not privileged; unauthenticated ingest is refused by the dispatcher). Rate limit 120 points / 60 s, key prefix `telemetry_browser_traces`.
- **Body:** OTLP/HTTP trace export as produced by `@opentelemetry/exporter-trace-otlp-http` (JSON today; `content-type` and `content-encoding` are forwarded verbatim so a protobuf or gzip switch needs no proxy change). 1 MB cap, enforced on declared `content-length` before buffering — unconditionally, even while disabled — and re-checked during a capped streaming read for clients that lie or omit the header.
- **Responses:** `204` accepted-and-dropped (telemetry disabled — keeps stale clients quiet), `202` forwarded, `413` over cap, `502` collector rejected/unreachable (logged, never thrown). Fire-and-forget by design; the client never retries.
- The package export surface grows additively: `@open-mercato/telemetry/browser` (new entry), `src/trace-headers.ts` constants. The server facade and its rules are untouched.

## Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
| --- | --- | --- | --- | --- |
| Span-ingest endpoint abused as an authenticated write amplifier | medium | proxy route | requireAuth + 120/min rate limit + 1 MB pre-buffer cap + 5 s collector timeout | low — bounded per-user cost |
| Collector credential leaking to the client | high | config | Credential only ever attached server-side in the proxy; config passed to the client contains endpoint path, service name, environment, sampling only | negligible |
| RUM SDK slowing the app it measures | medium | client bundle | Dynamic `import()` behind a server-resolved null-by-default config; module-level bootstrap guard; all failures swallowed | negligible while disabled; small deferred chunk when enabled |
| Double-instrumented or recursive fetch via the `__omOriginalFetch` wrapper | medium | client | The documented fetch-patch swap instruments native fetch exactly once for both call paths; export URL is in `ignoreUrls` | low |
| Trace-id spoofing via inbound headers | medium | server propagator | Unchanged trust model: bare `traceparent` ignored; backup header only continues traces where the server already accepted that pattern | unchanged from base spec |
| Template/monorepo drift | low | create-app | Sync checklist item 15 + template files updated in the same change; create-app tests assert module fact-sheet + harness coverage (OMH-214) | low |

## Final Compliance Report

- Tenant/organization scoping: not applicable — no data reads/writes; auth context is used only as an ingress gate.
- No new production dependencies outside the existing optional OTel family; `react` is an optional peer used only by the `/browser` entry.
- Contract surfaces: additive only (new module, new route, new package entry); `BACKWARD_COMPATIBILITY.md` deprecation protocol not triggered.
- Validation run: `yarn generate`, `yarn build:packages`, `yarn typecheck`, `yarn lint` (pre-existing warnings only), telemetry package tests (103), create-app tests (466 pass), `yarn agents:check-budget`.

## Integration coverage

- `packages/telemetry/src/modules/telemetry/__integration__/TC-TELEMETRY-001.spec.ts` — `POST /api/telemetry/browser-traces`: 401 unauthenticated, 202/204 authenticated accept, 413 oversized payload.
- Unit: `packages/telemetry/src/__tests__/browser-config.test.ts` (config resolution gates, sampling clamps, collector URL/header parsing) and `browser-traces-route.test.ts` (proxy forward, credential injection, failure statuses, size caps).
- Standalone harness: evaluation case OMH-214 asserts agents route "add client-side telemetry" requests to the installed module facts (`.ai/guides/modules/telemetry.md`) instead of building a bespoke ingest route.
- Key UI path: the wiring renders nothing (`BrowserTelemetry` returns `null`); there is no user-visible surface to exercise beyond the layout rendering already covered by existing backend page tests.

## Non-goals / future work

- Customer-portal and storefront RUM (the component is backoffice-wired only; the entry is reusable when that lands).
- Browser metrics/logs export (traces only), protobuf OTLP encoding, and zone.js-based async context for user-interaction spans.

## Changelog

- 2026-08-11 — Initial implementation: browser entry, `telemetry` module proxy, app + create-app template wiring, env/CLI adoption blocks, unit + integration tests, harness case OMH-214.
