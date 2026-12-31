/** Optional profile exclusions supplement the creation-time boundary. No repository has built-in exceptions. */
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
