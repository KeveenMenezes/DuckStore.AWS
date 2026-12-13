/**
 * duckstore-storefront canary (ADR-0022 §5) — CloudWatch Synthetics, syn-nodejs-playwright.
 *
 * 1. Home: answers 200 and links to at least one product (the first one is the product checked,
 *    so no product id is pinned here).
 * 2. Product page: answers 200 and shows a heading.
 * 3. Freshness: the page (an ISR/CDN-cached render) agrees with the product the BFF returns live.
 *    This is what catches the #218 regression, a product page stuck on an old price or stock.
 *    A disagreement gets one reload after retryDelayMs before failing, since a revalidation
 *    triggered by a recent change takes a few seconds to land.
 *
 * The runtime's pieces (the Synthetics library, fetch, the logger) come in as arguments, so
 * canary.test.ts drives the whole flow with fakes; index.ts wires the real ones.
 */
import type { synthetics as Synthetics } from '@aws/synthetics-playwright';
import type { Page } from 'playwright';
import { compareProductPage, productIdsFromLinks, productJsonLd } from './checks.ts';
import type { LiveProduct, ProductPageView } from './checks.ts';

export interface CanaryDeps {
  synthetics: Pick<typeof Synthetics, 'launch' | 'newPage' | 'executeStep' | 'close'>;
  fetch: typeof fetch;
  log: Pick<Console, 'info' | 'warn'>;
  siteUrl: string;
  retryDelayMs: number;
}

const NAVIGATION_TIMEOUT_MS = 30_000;

// The package declares StepConfiguration but does not export it.
type StepConfiguration = NonNullable<Parameters<typeof Synthetics.executeStep>[2]>;

const STEP: StepConfiguration = {
  screenshotOnStepStart: false,
  screenshotOnStepSuccess: true,
  screenshotOnStepFailure: true,
};

// The stock line of app/products/[id]/page.tsx: the <span> right after the lucide Package icon.
const STOCK_SPAN = 'svg.lucide-package + span';

const PRODUCT_QUERY = `query CanaryProduct($id: ID!) {
  product(id: $id) { id name price cashPrice stock }
}`;

async function open(page: Page, url: string): Promise<void> {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
  const status = response?.status() ?? 0;
  if (status !== 200) throw new Error(`${url} answered ${status}, expected 200`);
}

/** The product as the BFF returns it now — the same anonymous path the browser takes. */
async function fetchLiveProduct(deps: CanaryDeps, id: string): Promise<LiveProduct> {
  const response = await deps.fetch(`${deps.siteUrl}/api/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: PRODUCT_QUERY, variables: { id } }),
  });
  if (!response.ok) throw new Error(`BFF answered ${response.status} for product ${id}`);
  const body = (await response.json()) as { data?: { product?: LiveProduct | null }; errors?: unknown[] };
  if (body.errors?.length) throw new Error(`BFF errors for product ${id}: ${JSON.stringify(body.errors)}`);
  if (!body.data?.product) throw new Error(`BFF has no product ${id}`);
  return body.data.product;
}

async function readProductPage(page: Page): Promise<ProductPageView> {
  const scripts = await page.$$eval('script[type="application/ld+json"]', (nodes) =>
    nodes.map((node) => node.textContent ?? ''),
  );
  const [stockText = null] = await page.$$eval(STOCK_SPAN, (nodes) => nodes.map((node) => node.textContent));
  const text = await page.evaluate(() => document.body.innerText);
  return { jsonLd: productJsonLd(scripts), text, stockText };
}

export async function runCanary(deps: CanaryDeps): Promise<void> {
  const siteUrl = deps.siteUrl.replace(/\/$/, '');
  if (!siteUrl) throw new Error('SITE_URL is not set');
  deps = { ...deps, siteUrl };
  const { synthetics, log } = deps;

  try {
    const browser = await synthetics.launch();
    const page = await synthetics.newPage(browser);
    // Routing turns Chromium's HTTP cache off. Without it the freshness retry's reload of an
    // unchanged page is a 304 out of the browser cache, which open() rejects — the run would fail
    // on the status and never say what differs. Every navigation goes to the CDN, which is the
    // cache this canary means to check.
    await page.route('**/*', (route) => route.continue());

    let productId = '';
    let productUrl = '';

    await synthetics.executeStep(
      'home',
      async () => {
        await open(page, `${siteUrl}/`);
        const hrefs = await page.$$eval('a[href^="/products/"]', (links) => links.map((a) => a.getAttribute('href')));
        const ids = productIdsFromLinks(hrefs);
        if (ids.length === 0) throw new Error('the home page links to no product');
        productId = ids[0];
        productUrl = `${siteUrl}/products/${productId}`;
        log.info(`home lists ${ids.length} products; checking ${productId}`);
      },
      STEP,
      page,
    );

    await synthetics.executeStep(
      'productPage',
      async () => {
        await open(page, productUrl);
        await page.waitForSelector('h1', { timeout: NAVIGATION_TIMEOUT_MS });
      },
      STEP,
      page,
    );

    await synthetics.executeStep(
      'productIsFresh',
      async () => {
        let problems = compareProductPage(await readProductPage(page), await fetchLiveProduct(deps, productId));
        if (problems.length > 0) {
          log.warn(
            `product ${productId} disagrees with the BFF, reloading in ${deps.retryDelayMs} ms: ${problems.join('; ')}`,
          );
          await new Promise((resolve) => setTimeout(resolve, deps.retryDelayMs));
          await open(page, productUrl);
          problems = compareProductPage(await readProductPage(page), await fetchLiveProduct(deps, productId));
        }
        if (problems.length > 0) {
          throw new Error(`product page ${productUrl} is stale: ${problems.join('; ')}`);
        }
        log.info(`product ${productId} matches the BFF`);
      },
      STEP,
      page,
    );
  } finally {
    await synthetics.close();
  }
}
