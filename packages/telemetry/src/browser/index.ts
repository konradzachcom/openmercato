/**
 * Browser RUM entry — the ONLY part of `@open-mercato/telemetry` a client
 * bundle may reach. Import from `@open-mercato/telemetry/browser`.
 *
 * `resolveBrowserTelemetryConfig()` runs on the server (it reads `process.env`)
 * and its result is passed to `<BrowserTelemetry />` as a prop; the component
 * is a `'use client'` boundary that dynamically loads the OTel web SDK only
 * when the config is non-null.
 */
export { BrowserTelemetry } from './BrowserTelemetry'
export {
  BROWSER_TRACES_PATH,
  resolveBrowserTelemetryConfig,
  resolveCollectorTracesUrl,
  resolveCollectorHeaders,
} from './config'
export type { BrowserTelemetryConfig } from './config'
export { BACKUP_TRACEPARENT_HEADER, BACKUP_TRACESTATE_HEADER } from '../trace-headers'
