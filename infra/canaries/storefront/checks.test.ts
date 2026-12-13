// Run with: npm run test:canaries (from infra/)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  productIdsFromLinks,
  payNowPrice,
  expectedStockText,
  productJsonLd,
  normalizeStockText,
  compareProductPage,
} from './checks.ts';
import type { LiveProduct, ProductPageView } from './checks.ts';

const live: LiveProduct = { id: 'p-1', name: 'Junior Go Developer', price: 43.7, cashPrice: 42.39, stock: 25 };

function pageFor(
  product: LiveProduct,
  { price = payNowPrice(product), stock = product.stock }: { price?: number; stock?: number } = {},
): ProductPageView & { jsonLd: NonNullable<ProductPageView['jsonLd']> } {
  return {
    jsonLd: {
      '@type': 'Product',
      sku: product.id,
      offers: {
        price: price.toFixed(2),
        availability: stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      },
    },
    text: `${product.name}\n$${price.toFixed(2)}\n${expectedStockText(stock)}\nAdd to cart`,
    stockText: expectedStockText(stock),
  };
}

test('productIdsFromLinks keeps product links once, in order', () => {
  const ids = productIdsFromLinks(['/', '/products/a', '/cart', '/products/b', '/products/a', null, '/products/']);
  assert.deepEqual(ids, ['a', 'b']);
});

test('payNowPrice takes the cash price only when it is lower', () => {
  assert.equal(payNowPrice({ price: 10, cashPrice: 9 }), 9);
  assert.equal(payNowPrice({ price: 10, cashPrice: 0 }), 10);
  assert.equal(payNowPrice({ price: 10, cashPrice: 12 }), 10);
});

test('productJsonLd skips other and malformed scripts', () => {
  const ld = productJsonLd(['not json', '{"@type":"Organization"}', '{"@type":"Product","sku":"x"}']);
  assert.equal(ld?.sku, 'x');
  assert.equal(productJsonLd(['{"@type":"WebSite"}']), null);
});

test('normalizeStockText trims the span text and treats empty as missing', () => {
  assert.equal(normalizeStockText('  5 in\n stock '), '5 in stock');
  assert.equal(normalizeStockText('Out of stock'), 'Out of stock');
  assert.equal(normalizeStockText('   '), null);
  assert.equal(normalizeStockText(null), null);
});

test('a page that matches the live product has no problems', () => {
  assert.deepEqual(compareProductPage(pageFor(live), live), []);
});

test('an out-of-stock product that the page shows out of stock has no problems', () => {
  const soldOut = { ...live, stock: 0 };
  assert.deepEqual(compareProductPage(pageFor(soldOut), soldOut), []);
});

test('a stale price is reported in both the JSON-LD and the visible text', () => {
  const problems = compareProductPage(pageFor(live, { price: 40 }), live);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /JSON-LD price is 40.00, live price is 42.39/);
  assert.match(problems[1], /does not show the live price \$42.39/);
});

test('a stale stock count is reported', () => {
  const problems = compareProductPage(pageFor(live, { stock: 30 }), live);
  assert.deepEqual(problems, ['the page shows "30 in stock", live stock says "25 in stock"']);
});

test('a page still in stock for a sold-out product is reported twice', () => {
  const soldOut = { ...live, stock: 0 };
  const problems = compareProductPage(pageFor(soldOut, { stock: 3 }), soldOut);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /availability is https:\/\/schema.org\/InStock, live stock is 0/);
  assert.match(problems[1], /shows "3 in stock", live stock says "Out of stock"/);
});

test('a description mentioning "N in stock" does not stand in for the stock span', () => {
  const soldOut = { ...live, stock: 0 };
  const page = pageFor(soldOut);
  page.text = `Ships when 2 in stock again\n${page.text}`;
  assert.deepEqual(compareProductPage(page, soldOut), []);
});

test('a page without the stock span is reported', () => {
  const page = pageFor(live);
  page.stockText = null;
  assert.deepEqual(compareProductPage(page, live), ['the page shows "no stock text", live stock says "25 in stock"']);
});

test('a page without JSON-LD or the product name is reported', () => {
  const page: ProductPageView = { jsonLd: null, text: '$42.39 25 in stock', stockText: '25 in stock' };
  assert.deepEqual(compareProductPage(page, live), [
    'the page has no schema.org Product JSON-LD',
    'the page does not show the product name "Junior Go Developer"',
  ]);
});

test('a JSON-LD for another product is reported', () => {
  const page = pageFor(live);
  page.jsonLd.sku = 'p-2';
  assert.deepEqual(compareProductPage(page, live), ['JSON-LD sku is p-2, expected p-1']);
});
