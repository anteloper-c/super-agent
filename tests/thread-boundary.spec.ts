import { expect, it } from 'vitest'
import { matchesThread, normalizeExclusions } from '../src/github-exclusions.ts'

it('checks thread identity and profile exclusions independently of thread age', () => {
  const githubRules = { exclusions: normalizeExclusions(['Example/Other#47']) }
  for (const pr of [true, false]) {
    const d = { repository: 'example/project', githubRules }
    const root = { number: 47, created_at: '2018-01-01T00:00:00Z',
      html_url: `https://github.com/${d.repository}/${pr ? 'pull' : 'issues'}/47` }
    expect(matchesThread(d, root, pr)).toBe(true)
    expect(matchesThread(d, root, !pr)).toBe(false)
    expect(matchesThread(d, root, pr, 48)).toBe(false)
    const other = { repository: 'example/other', githubRules }
    expect(matchesThread(other, root, pr)).toBe(false)
    expect(matchesThread(other, { ...root, html_url: root.html_url.replace('/project/', '/other/') }, pr)).toBe(false)
  }
})
