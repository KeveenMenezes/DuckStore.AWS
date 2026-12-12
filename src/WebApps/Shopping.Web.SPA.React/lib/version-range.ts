/**
 * The subset of npm's semver ranges a package.json peerDependencies entry uses:
 * comparator sets joined by `||`, each a space-separated list of `>=`, `>`,
 * `<=`, `<` or `=` comparators on full `major.minor.patch` versions — e.g.
 * `>=15.5.29 <16 || >=16.4.5`. A missing minor/patch counts as 0, so `<16`
 * means below 16.0.0. Pre-release versions are not supported: they throw.
 */
type Version = [number, number, number]

function parse(text: string): Version {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text.trim())
  if (!match) throw new Error(`Unsupported version: "${text}"`)
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)]
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

function meets(version: Version, comparator: string): boolean {
  const match = /^(>=|<=|>|<|=)?(.+)$/.exec(comparator)
  if (!match) throw new Error(`Unsupported comparator: "${comparator}"`)
  const order = compare(version, parse(match[2]))
  switch (match[1] ?? '=') {
    case '>=': return order >= 0
    case '>': return order > 0
    case '<=': return order <= 0
    case '<': return order < 0
    default: return order === 0
  }
}

export function satisfies(version: string, range: string): boolean {
  const parsed = parse(version)
  return range
    .split('||')
    .some((set) => set.trim().split(/\s+/).every((comparator) => meets(parsed, comparator)))
}
