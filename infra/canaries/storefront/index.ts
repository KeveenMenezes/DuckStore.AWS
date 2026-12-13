/**
 * The canary's entry point (`index.handler`). `@aws/synthetics-playwright` is provided by the
 * syn-nodejs-playwright runtime; the npm package of the same name only carries its types, so the
 * bundle keeps it external (infra/constructs/canary-code.ts).
 */
import { synthetics } from '@aws/synthetics-playwright';
import { runCanary } from './canary.ts';

export const handler = async (): Promise<void> =>
  runCanary({
    synthetics,
    fetch,
    log: console,
    siteUrl: process.env.SITE_URL ?? '',
    retryDelayMs: Number(process.env.RETRY_DELAY_MS ?? 30_000),
  });
