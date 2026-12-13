/**
 * CloudWatch RUM settings for the storefront (ADR-0022 §6), resolved from the environment
 * sst.config.ts injects at build time. A pure module, so the PII rules below are unit-tested
 * without a browser; `RumMonitor` (shared/layout/rum-monitor.tsx) hands them to aws-rum-web.
 *
 * No app monitor id means no RUM: `pnpm dev` and Aspire run with nothing sent anywhere. A deployed
 * stage always has an id: sst.config.ts reads the DuckStoreMonitoringStack export and the SST
 * deploy fails without it, so that stack goes first (ADR-0022 §6).
 */

/** The subset of aws-rum-web's config this app sets (kept structural so this file has no import). */
export interface RumClientConfig {
  sessionSampleRate: number
  allowCookies: boolean
  signing: boolean
  enableXRay: boolean
  pagesToExclude: RegExp[]
  telemetries: (string | [string, Record<string, unknown>])[]
}

export interface RumSettings {
  appMonitorId: string
  /** aws-rum-web wants a version; the storefront has no release numbering, so every build is 1.0.0. */
  appVersion: string
  region: string
  config: RumClientConfig
}

export interface RumEnvironment {
  NEXT_PUBLIC_RUM_APP_MONITOR_ID?: string
  NEXT_PUBLIC_RUM_REGION?: string
  NEXT_PUBLIC_RUM_SAMPLE_RATE?: string
}

const DEFAULT_REGION = 'us-east-1'

/**
 * Pages whose events are never recorded: the checkout (card and address), the signed-in
 * customer's own pages and the route handlers. aws-rum-web tests these against the full URL
 * (`document.location`) and drops every event — page view, error, vitals, HTTP — while the current
 * page matches.
 */
export const RUM_PAGES_TO_EXCLUDE: RegExp[] = [
  /^https?:\/\/[^/]+\/checkout(?:[/?#]|$)/,
  /^https?:\/\/[^/]+\/my-[^/?#]*(?:[/?#]|$)/,
  /^https?:\/\/[^/]+\/api(?:[/?#]|$)/,
]

/** The only HTTP calls recorded: the browser's BFF. URL, method and status — never a body. */
export const RUM_HTTP_URLS_TO_INCLUDE: RegExp[] = [/\/api\/graphql(?:[?#]|$)/]

/** The fields of a PerformanceEntry (a PerformanceResourceTiming for resources) the filter reads. */
export interface RumPerformanceEntry {
  entryType: string
  name: string
  initiatorType?: string
}

/**
 * Which resource timings the `performance` telemetry drops. aws-rum-web's default drops every
 * fetch/XHR, and its `http` events carry no duration (it times calls only through X-Ray), so the
 * BFF's latency would be collected nowhere. This keeps its rule (non-http(s) resources and other
 * fetch/XHR calls are dropped) but lets the `/api/graphql` calls through: each becomes a resource
 * event with its duration and URL — a POST, so no query string, and never a body.
 */
export function ignorePerformanceEntry(entry: RumPerformanceEntry): boolean {
  if (entry.entryType !== 'resource') return false
  if (!/^https?:/.test(entry.name)) return true
  const isCall = /^(fetch|xmlhttprequest)$/.test(entry.initiatorType ?? '')
  return isCall && !RUM_HTTP_URLS_TO_INCLUDE.some((url) => url.test(entry.name))
}

/**
 * Resource types recorded in full: aws-rum-web's defaults plus `other`, which is what a fetch to
 * the BFF is classified as. Left out, `other` is sampled — ten events a page load, shared with
 * images — and most BFF calls would be lost.
 */
export const RUM_RECORD_ALL_RESOURCE_TYPES = ['document', 'script', 'stylesheet', 'font', 'other']

/** 0..1; anything missing or unreadable is 1 (every session), the dev default — see ADR-0022 §6. */
export function parseSampleRate(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 1
  const rate = Number(raw)
  if (!Number.isFinite(rate)) return 1
  return Math.min(1, Math.max(0, rate))
}

export function rumSettings(env: RumEnvironment): RumSettings | null {
  const appMonitorId = env.NEXT_PUBLIC_RUM_APP_MONITOR_ID?.trim()
  if (!appMonitorId) return null

  return {
    appMonitorId,
    appVersion: '1.0.0',
    region: env.NEXT_PUBLIC_RUM_REGION?.trim() || DEFAULT_REGION,
    config: {
      sessionSampleRate: parseSampleRate(env.NEXT_PUBLIC_RUM_SAMPLE_RATE),
      // No cwr_s/cwr_u cookies: no user id and no session carried across page loads. Each load
      // is its own session, which is enough for errors, vitals and latency.
      allowCookies: false,
      // The app monitor's resource-based policy accepts unsigned PutRumEvents, so there is no
      // Cognito identity pool and no credentials in the browser.
      signing: false,
      enableXRay: false,
      pagesToExclude: RUM_PAGES_TO_EXCLUDE,
      telemetries: [
        'errors',
        ['performance', { ignore: ignorePerformanceEntry, recordAllTypes: RUM_RECORD_ALL_RESOURCE_TYPES }],
        // recordAllRequests: by default only failed calls are recorded; every call's status is
        // what the error rate of the BFF is read from (its latency comes from `performance`).
        ['http', { urlsToInclude: RUM_HTTP_URLS_TO_INCLUDE, recordAllRequests: true }],
      ],
    },
  }
}
