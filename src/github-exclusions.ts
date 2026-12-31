/** Optional profile exclusions apply to every GitHub reader. No repository has built-in exceptions. */
export interface GithubExclusions {
  readonly exclusions: readonly string[]
}

export function normalizeExclusions(values: readonly string[]): readonly string[] {
  if (values.some(x => !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d*$/.test(x))) {
    throw new Error('Expected owner/repository#number in githubExcludedThreads')
  }
  return [...new Set(values.map(x => x.toLowerCase()))].sort()
}

export function excluded(d: { repository: string; githubRules?: GithubExclusions }, number: unknown): boolean {
  if (typeof number !== 'number' && typeof number !== 'string') return false
  const id = d.repository.toLowerCase() + '#' + String(number)
  return !!d.githubRules?.exclusions.includes(id)
}

/** Validate repository and thread identity. Each stream applies its own cursor to the event. */
export function matchesThread(d: { repository: string; githubRules?: GithubExclusions },
  item: { number: number; html_url: string }, pull: boolean, expected = item.number): boolean {
  return Number.isSafeInteger(expected) && expected > 0 && item.number === expected
    && !excluded(d, expected)
    && item.html_url.toLowerCase() === ('https://github.com/' + d.repository + (pull ? '/pull/' : '/issues/') + expected).toLowerCase()
}
