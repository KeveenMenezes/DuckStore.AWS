import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import semver from 'semver'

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
    semver.satisfies(next.version, range),
    `next ${next.version} is outside @opennextjs/aws ${openNext.version}'s peer range "${range}": bump them together`,
  )
})
