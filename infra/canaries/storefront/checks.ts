/**
 * Pure checks for the duckstore-storefront canary: no browser, no network, so `node --test`
 * covers them. canary.ts gathers what the page shows and what the BFF answers, and these decide
 * whether the two agree.
 *
 * The rules mirror the SPA on purpose: payNowPrice is product-json-ld.tsx's, the price text is
 * shared/lib/format.ts's formatUSD, and the stock text is app/products/[id]/page.tsx's. If one of
 * those changes, change it here too.
 */

/** The product as the BFF's `product(id)` query returns it. */
export interface LiveProduct {
  id: string;
  name: string;
  price: number;
  cashPrice: number;
  stock: number;
}

/** The schema.org Product JSON-LD fields the check reads. */
export interface ProductJsonLd {
  '@type': 'Product';
  sku?: string;
  offers?: { price?: string; availability?: string };
}

/** What the product page shows. */
export interface ProductPageView {
  jsonLd: ProductJsonLd | null;
  /** The page's visible text. */
  text: string;
  /** The stock span's text (next to the Package icon), or null when the span is missing. */
  stockText: string | null;
}

const PRODUCT_PATH = /^\/products\/([^/?#]+)$/;

/** The product ids the home page links to, in page order, without duplicates. */
export function productIdsFromLinks(hrefs: ReadonlyArray<string | null>): string[] {
  const ids: string[] = [];
  for (const href of hrefs) {
    const match = PRODUCT_PATH.exec(href ?? '');
    if (match && !ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

/** The figure a buyer actually pays: the cash price when it is a real perk, else the price. */
export function payNowPrice(product: Pick<LiveProduct, 'price' | 'cashPrice'>): number {
  const hasCashPerk = product.cashPrice > 0 && product.cashPrice < product.price;
  return hasCashPerk ? product.cashPrice : product.price;
}

export function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

export function expectedStockText(stock: number): string {
  return stock > 0 ? `${stock} in stock` : 'Out of stock';
}

/** The schema.org Product block among the page's JSON-LD scripts, or null. */
export function productJsonLd(scripts: readonly string[]): ProductJsonLd | null {
  for (const text of scripts) {
    try {
      const data: unknown = JSON.parse(text);
      if (typeof data === 'object' && data !== null && (data as { '@type'?: unknown })['@type'] === 'Product') {
        return data as ProductJsonLd;
      }
    } catch {
      // Another script's malformed JSON is not this check's concern.
    }
  }
  return null;
}

/**
 * The stock line as the page shows it ("N in stock" / "Out of stock"), from the stock span itself
 * (canary.ts reads the span next to the Package icon, not the whole page, so a description or a
 * review mentioning "2 in stock" can't be taken for it). Null when the span is missing.
 */
export function normalizeStockText(spanText: string | null): string | null {
  if (spanText == null) return null;
  const text = spanText.replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

/**
 * Compares what the product page shows (its JSON-LD and visible text) with the product the BFF
 * returns live. Returns the list of disagreements; empty means the page is fresh.
 */
export function compareProductPage(page: ProductPageView, live: LiveProduct): string[] {
  const problems: string[] = [];
  const price = payNowPrice(live);
  const stockText = expectedStockText(live.stock);

  if (!page.jsonLd) {
    problems.push('the page has no schema.org Product JSON-LD');
  } else {
    const offer = page.jsonLd.offers ?? {};
    if (page.jsonLd.sku !== live.id) {
      problems.push(`JSON-LD sku is ${page.jsonLd.sku}, expected ${live.id}`);
    }
    if (offer.price !== price.toFixed(2)) {
      problems.push(`JSON-LD price is ${offer.price}, live price is ${price.toFixed(2)}`);
    }
    const availability = live.stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock';
    if (offer.availability !== availability) {
      problems.push(`JSON-LD availability is ${offer.availability}, live stock is ${live.stock}`);
    }
  }

  if (!page.text.includes(live.name)) {
    problems.push(`the page does not show the product name "${live.name}"`);
  }
  if (!page.text.includes(formatUsd(price))) {
    problems.push(`the page does not show the live price ${formatUsd(price)}`);
  }
  const shownStock = normalizeStockText(page.stockText);
  if (shownStock !== stockText) {
    problems.push(`the page shows "${shownStock ?? 'no stock text'}", live stock says "${stockText}"`);
  }

  return problems;
}
