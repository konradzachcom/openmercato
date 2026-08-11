/**
 * Server-side resolution of the browser-RUM configuration.
 *
 * Everything is derived from the telemetry env the host already sets
 * (`TELEMETRY_BACKEND`, `OTEL_EXPORTER_OTLP_*`), so enabling RUM is one flag and
 * no new endpoint plumbing. Resolved at request time in the backend layout
 * (`force-dynamic`) and passed to the client as props — deliberately NOT
 * `NEXT_PUBLIC_*`, which would bake the values into the build and require a
 * rebuild to toggle.
 *
 * This module is server-only (it reads `process.env`). The client component
 * imports only the exported type and the dependency-free `trace-headers`
 * constants.
 */
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'

/** Same-origin path the browser exporter posts to; served by the `telemetry` module's API route. */
export const BROWSER_TRACES_PATH = '/api/telemetry/browser-traces'

export type BrowserTelemetryConfig = {
  /** Same-origin OTLP endpoint (the proxy route). */
  endpoint: string
  serviceName: string
  /** `deployment.environment` — kept as a plain attribute name to match existing server spans. */
  environment: string | null
  samplingRatio: number
}

/** `deployment.environment=dev,foo=bar` → `dev`. */
function readDeploymentEnvironment(raw: string | undefined): string | null {
  if (!raw) return null
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=')
    if (idx === -1) continue
    if (pair.slice(0, idx).trim() !== 'deployment.environment') continue
    const value = pair.slice(idx + 1).trim()
    if (value) return value
  }
  return null
}

function readSamplingRatio(raw: string | undefined): number {
  if (!raw) return 1
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return 1
  return Math.min(1, Math.max(0, parsed))
}

/**
 * Returns `null` when browser telemetry is off — which is the default
 * everywhere, including local. Requires an active server telemetry backend
 * *and* an explicit opt-in: RUM without a reachable collector is pure overhead
 * in the client bundle.
 */
export function resolveBrowserTelemetryConfig(): BrowserTelemetryConfig | null {
  if (!parseBooleanWithDefault(process.env.TELEMETRY_BROWSER_ENABLED, false)) return null
  if (!isTelemetryBackendEnabled()) return null
  if (!resolveCollectorTracesUrl()) return null

  const serviceName =
    process.env.TELEMETRY_BROWSER_SERVICE_NAME?.trim() ||
    `${process.env.OTEL_SERVICE_NAME?.trim() || 'open-mercato'}-browser`

  return {
    endpoint: BROWSER_TRACES_PATH,
    serviceName,
    environment: readDeploymentEnvironment(process.env.OTEL_RESOURCE_ATTRIBUTES),
    samplingRatio: readSamplingRatio(process.env.TELEMETRY_BROWSER_SAMPLING_RATIO),
  }
}

/**
 * Where the proxy forwards to. Per the OTLP spec a signal-specific endpoint is
 * used verbatim, while the generic one gets `/v1/traces` appended.
 */
export function resolveCollectorTracesUrl(): string | null {
  const signal = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()
  if (signal) return signal
  const generic = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
  if (!generic) return null
  return `${generic.replace(/\/+$/, '')}/v1/traces`
}

/**
 * `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic <b64>,key=value` → header record.
 * Split on the FIRST `=` only: base64 credentials routinely end in `=` padding.
 */
export function resolveCollectorHeaders(): Record<string, string> {
  const raw = process.env.OTEL_EXPORTER_OTLP_HEADERS?.trim()
  if (!raw) return {}
  const headers: Record<string, string> = {}
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=')
    if (idx <= 0) continue
    const key = pair.slice(0, idx).trim()
    const value = pair.slice(idx + 1).trim()
    if (key && value) headers[key] = value
  }
  return headers
}
