import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ignorePerformanceEntry,
  parseSampleRate,
  RUM_RECORD_ALL_RESOURCE_TYPES,
  RUM_HTTP_URLS_TO_INCLUDE,
  RUM_PAGES_TO_EXCLUDE,
  rumSettings,
} from './rum-config.ts'

const excluded = (url: string) => RUM_PAGES_TO_EXCLUDE.some((re) => re.test(url))
const recordedCall = (url: string) => RUM_HTTP_URLS_TO_INCLUDE.some((re) => re.test(url))

test('no app monitor id means no RUM', () => {
  assert.equal(rumSettings({}), null)
  assert.equal(rumSettings({ NEXT_PUBLIC_RUM_APP_MONITOR_ID: '  ' }), null)
})

test('settings come from the environment, us-east-1 by default', () => {
  const settings = rumSettings({ NEXT_PUBLIC_RUM_APP_MONITOR_ID: 'abc-123' })
  assert.equal(settings?.appMonitorId, 'abc-123')
  assert.equal(settings?.region, 'us-east-1')
  assert.equal(settings?.config.sessionSampleRate, 1)

  const other = rumSettings({
    NEXT_PUBLIC_RUM_APP_MONITOR_ID: 'abc-123',
    NEXT_PUBLIC_RUM_REGION: 'sa-east-1',
    NEXT_PUBLIC_RUM_SAMPLE_RATE: '0.25',
  })
  assert.equal(other?.region, 'sa-east-1')
  assert.equal(other?.config.sessionSampleRate, 0.25)
})

test('no cookies, no signing, no X-Ray', () => {
  const config = rumSettings({ NEXT_PUBLIC_RUM_APP_MONITOR_ID: 'abc-123' })!.config
  assert.equal(config.allowCookies, false)
  assert.equal(config.signing, false)
  assert.equal(config.enableXRay, false)
})

test('checkout, account pages and route handlers are never recorded', () => {
  for (const url of [
    'https://duckstore.dev.keveenmenezes.com/checkout',
    'https://duckstore.dev.keveenmenezes.com/checkout?step=payment',
    'https://duckstore.dev.keveenmenezes.com/checkout/',
    'https://duckstore.dev.keveenmenezes.com/my-orders',
    'https://duckstore.dev.keveenmenezes.com/my-profile#address',
    'https://duckstore.dev.keveenmenezes.com/my-points',
    'https://duckstore.dev.keveenmenezes.com/api/auth/callback?code=x',
  ]) {
    assert.ok(excluded(url), url)
  }
})

test('the catalog pages are recorded', () => {
  for (const url of [
    'https://duckstore.dev.keveenmenezes.com/',
    'https://duckstore.dev.keveenmenezes.com/products/42',
    'https://duckstore.dev.keveenmenezes.com/cart',
    'https://duckstore.dev.keveenmenezes.com/challenges',
    // A product whose id merely contains the words is not an excluded page.
    'https://duckstore.dev.keveenmenezes.com/products/checkout-duck',
    'https://duckstore.dev.keveenmenezes.com/products/my-duck',
  ]) {
    assert.ok(!excluded(url), url)
  }
})

test('only the BFF calls are recorded, the good ones too', () => {
  assert.ok(recordedCall('https://duckstore.dev.keveenmenezes.com/api/graphql'))
  assert.ok(recordedCall('/api/graphql'))
  assert.ok(!recordedCall('https://duckstore.dev.keveenmenezes.com/api/auth/me'))
  assert.ok(!recordedCall('https://img-duckstore.dev.keveenmenezes.com/p/1.webp'))

  const http = rumSettings({ NEXT_PUBLIC_RUM_APP_MONITOR_ID: 'abc-123' })!.config.telemetries.find(
    (t) => Array.isArray(t) && t[0] === 'http',
  ) as [string, Record<string, unknown>]
  assert.equal(http[1].recordAllRequests, true)
})

test('sample rate is clamped to 0..1 and defaults to every session', () => {
  assert.equal(parseSampleRate(undefined), 1)
  assert.equal(parseSampleRate(''), 1)
  assert.equal(parseSampleRate('nope'), 1)
  assert.equal(parseSampleRate('0'), 0)
  assert.equal(parseSampleRate('0.1'), 0.1)
  assert.equal(parseSampleRate('7'), 1)
  assert.equal(parseSampleRate('-1'), 0)
})

// aws-rum-web's http event carries no timing without X-Ray, and its resource plugin drops fetch/XHR
// entries by default, so the BFF latency is only recorded if the performance telemetry keeps them.
test('the latency of the BFF calls is recorded', () => {
  const performance = rumSettings({ NEXT_PUBLIC_RUM_APP_MONITOR_ID: 'abc-123' })!.config.telemetries.find(
    (t) => Array.isArray(t) && t[0] === 'performance',
  ) as [string, { ignore?: (entry: object) => boolean }] | undefined
  const bffCall = {
    entryType: 'resource',
    initiatorType: 'fetch',
    name: 'https://duckstore.dev.keveenmenezes.com/api/graphql',
  }
  assert.equal(performance?.[1].ignore?.(bffCall), false)
})

test('the performance telemetry keeps aws-rum-web dropping every other call and non-http resources', () => {
  const site = 'https://duckstore.dev.keveenmenezes.com'
  assert.equal(ignorePerformanceEntry({ entryType: 'resource', initiatorType: 'fetch', name: `${site}/products/1?_rsc=abc` }), true)
  assert.equal(ignorePerformanceEntry({ entryType: 'resource', initiatorType: 'xmlhttprequest', name: `${site}/api/auth/me` }), true)
  assert.equal(ignorePerformanceEntry({ entryType: 'resource', initiatorType: 'xmlhttprequest', name: `${site}/api/graphql` }), false)
  assert.equal(ignorePerformanceEntry({ entryType: 'resource', initiatorType: 'img', name: 'data:image/png;base64,AAAA' }), true)
  assert.equal(ignorePerformanceEntry({ entryType: 'resource', initiatorType: 'script', name: `${site}/_next/static/chunks/app.js` }), false)
  assert.equal(ignorePerformanceEntry({ entryType: 'navigation', name: `${site}/` }), false)
})

test('every BFF call is recorded, not sampled: the resource type of a fetch is recorded in full', () => {
  const performance = rumSettings({ NEXT_PUBLIC_RUM_APP_MONITOR_ID: 'abc-123' })!.config.telemetries.find(
    (t) => Array.isArray(t) && t[0] === 'performance',
  ) as [string, { recordAllTypes?: string[] }] | undefined
  assert.deepEqual(performance?.[1].recordAllTypes, RUM_RECORD_ALL_RESOURCE_TYPES)
  assert.ok(RUM_RECORD_ALL_RESOURCE_TYPES.includes('other'))
})
