import { expect, it } from 'vitest'
import { eligible } from '../src/history.ts'
import { normalizeExclusions } from '../src/github-exclusions.ts'

it('uses the root creation boundary across repositories and thread types', () => {
  const cutoverAt = '2026-01-02T00:00:00Z'
  for (const repository of ['example/project', 'another/repo']) {
    for (const pr of [true, false]) {
      const root = { number: 47, html_url: `https://github.com/${repository}/${pr ? 'pull' : 'issues'}/47` }
      const d = { repository, cutoverAt }
      for (const created_at of [undefined, 'invalid', '2026-01-01T23:59:59Z', cutoverAt]) {
        expect(eligible(d, { ...root, created_at }, pr)).toBe(false)
      }
      const current = { ...root, created_at: '2026-01-02T00:00:01Z' }
      expect(eligible(d, current, pr)).toBe(true)
      const githubRules = { exclusions: normalizeExclusions(['Example/Project#47']) }
      expect(eligible({ ...d, githubRules }, current, pr)).toBe(repository !== 'example/project')
    }
  }
})
