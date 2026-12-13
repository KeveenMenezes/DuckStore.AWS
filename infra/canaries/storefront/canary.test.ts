// Run with: npm run test:canaries (from infra/)
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { runCanary } from './canary.ts';
import type { CanaryDeps } from './canary.ts';
import type { LiveProduct } from './checks.ts';

const SITE = 'https://shop.test';
const product: LiveProduct = { id: 'p-1', name: 'Junior Go Developer', price: 10, cashPrice: 0, stock: 6 };

/**
 * A page like Chromium's: on a second visit to an unchanged page with its HTTP cache on, the
 * navigation is reported as 304. Routing requests (page.route) turns the cache off, as in Playwright.
 * `shownStock` is what the stock span says on each product-page visit, in order.
 */
function fakePage(shownStock: number[]) {
  const visited = new Set<string>();
  let cacheEnabled = true;
  let productVisits = 0;
  let stock = shownStock[0];
  const page = {
    route: async () => {
      cacheEnabled = false;
    },
    goto: async (url: string) => {
      const status = cacheEnabled && visited.has(url) ? 304 : 200;
      visited.add(url);
      if (url.includes('/products/')) stock = shownStock[Math.min(productVisits++, shownStock.length - 1)];
      return { status: () => status };
    },
    waitForSelector: async () => null,
    $$eval: async (selector: string) => {
      if (selector.startsWith('a[')) return [`/products/${product.id}`];
      if (selector.startsWith('svg.lucide-package')) return [`${stock} in stock`];
      return [
        JSON.stringify({
          '@type': 'Product',
          sku: product.id,
          offers: { price: '10.00', availability: 'https://schema.org/InStock' },
        }),
      ];
    },
    evaluate: async () => `${product.name}\n$10.00\n${stock} in stock`,
  };
  return page as unknown as Page;
}

function deps(page: Page): CanaryDeps & { closed: () => boolean } {
  let closed = false;
  return {
    synthetics: {
      launch: async () => ({}) as never,
      newPage: async () => page,
      executeStep: async (_name, step) => step(),
      close: async () => {
        closed = true;
      },
    },
    fetch: (async () => Response.json({ data: { product } })) as typeof fetch,
    log: { info() {}, warn() {} },
    siteUrl: `${SITE}/`,
    retryDelayMs: 0,
    closed: () => closed,
  };
}

test('a page that matches the BFF passes and closes the browser', async () => {
  const d = deps(fakePage([6]));
  await runCanary(d);
  assert.equal(d.closed(), true);
});

test('a page still stale after the reload fails naming what differs', async () => {
  const d = deps(fakePage([5]));
  await assert.rejects(runCanary(d), /is stale: the page shows "5 in stock", live stock says "6 in stock"/);
  assert.equal(d.closed(), true);
});

test('a page that disagrees once and is fresh after the reload passes', async () => {
  await runCanary(deps(fakePage([5, 6])));
});

test('a home without product links fails', async () => {
  const page = fakePage([6]);
  (page as unknown as { $$eval: () => Promise<string[]> }).$$eval = async () => [];
  await assert.rejects(runCanary(deps(page)), /the home page links to no product/);
});

test('a BFF error fails the run', async () => {
  const d = deps(fakePage([6]));
  d.fetch = (async () => new Response('nope', { status: 502 })) as typeof fetch;
  await assert.rejects(runCanary(d), /BFF answered 502 for product p-1/);
});
