"use client"

import { useEffect } from "react"
import { rumSettings } from "@/lib/observability/rum-config"

// One client per page load: React's dev double-mount and the root layout never re-running keep it
// that way, and this guard makes it explicit.
let started = false

/**
 * Starts the CloudWatch RUM web client (ADR-0022 §6) once the page is interactive. aws-rum-web is
 * loaded on demand, so it stays out of the first-load bundle and never runs on the server. Without
 * an app monitor id (local dev, Aspire) nothing is loaded.
 *
 * Next.js inlines NEXT_PUBLIC_* only when each is read by its literal name, hence the object below.
 */
export function RumMonitor() {
  useEffect(() => {
    if (started) return
    const settings = rumSettings({
      NEXT_PUBLIC_RUM_APP_MONITOR_ID: process.env.NEXT_PUBLIC_RUM_APP_MONITOR_ID,
      NEXT_PUBLIC_RUM_REGION: process.env.NEXT_PUBLIC_RUM_REGION,
      NEXT_PUBLIC_RUM_SAMPLE_RATE: process.env.NEXT_PUBLIC_RUM_SAMPLE_RATE,
    })
    if (!settings) return
    started = true

    import("aws-rum-web")
      .then(({ AwsRum }) => {
        new AwsRum(settings.appMonitorId, settings.appVersion, settings.region, settings.config)
      })
      .catch(() => {
        // Monitoring must never break the storefront: a blocked or failed load just means no RUM.
        started = false
      })
  }, [])

  return null
}
