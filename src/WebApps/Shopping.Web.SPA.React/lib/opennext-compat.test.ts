import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { satisfies } from './version-range.ts'

// OpenNext reimplements Next.js's cache internals, so a `next` outside the
// installed @opennextjs/aws's peer range can deploy fine and still break ISR.
// It happened with next 16.4.0 on @opennextjs/aws 4.0.3: Next stored pages
// under `/route-cache/...` keys that OpenNext never tagged, so revalidateTag()
// never refreshed /products/[id] (issue #218). pnpm only warns on a peer
// mismatch, so this test is what fails CI when one is bumped without the other.
// Read from disk: @opennextjs/aws's `exports` map doesn't expose package.json.
function installed<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../node_modules/${name}/package.json`, import.meta.url), 'utf8')) as T
}

test('the installed next is inside @opennextjs/aws peer range', () => {
  const next = installed<{ version: string }>('next')
  const openNext = installed<{ version: string; peerDependencies: { next: string } }>('@opennextjs/aws')
  const range = openNext.peerDependencies.next
  assert.ok(
    satisfies(next.version, range),
    `next ${next.version} is outside @opennextjs/aws ${openNext.version}'s peer range "${range}": bump them together`,
  )
})

test('satisfies reads peer ranges the way npm does', () => {
  const range = '>=15.5.29 <16 || >=16.4.5'
  assert.equal(satisfies('15.5.29', range), true)
  assert.equal(satisfies('15.9.0', range), true)
  assert.equal(satisfies('16.0.0', range), false)
  assert.equal(satisfies('16.4.0', range), false)
  assert.equal(satisfies('16.4.5', range), true)
  assert.equal(satisfies('17.0.0', range), true)
  assert.equal(satisfies('16.4.0', '>=16.2.6'), true)
  assert.equal(satisfies('2.0.0', '>1 <=2'), true)
  assert.equal(satisfies('1.0.0', '=1.0.0'), true)
  assert.throws(() => satisfies('16.5.0-canary.1', range))
})
