import { describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { Config, machineOf } from '../src/deployment.ts'
import { excluded } from '../src/github-exclusions.ts'
import { defaults, explicitKind, githubRules } from '../src/github-rules.ts'
import { issueTrigger } from '../src/sources/github-trigger.ts'
import { firstRelease } from '../src/history.ts'
import type { SettingsVersion } from '../src/app/store.ts'

const agent = 'sample-agent'
const repo = 'example/project'
const mixed = githubRules(['/yuer07', '/task'], true, ['Example/Project#42'])
describe('portable GitHub trigger settings', () => {
  it('accepts an absolute path on the running platform and applies the profile default', () => {
    const stateDir = resolve('empty-example')
    const machine = machineOf(Config({ stateDir }))
    expect(machine.githubRules).toEqual(defaults)
    expect(machine.stateDir).toBe(stateDir)
    expect(() => Config({ stateDir: 'relative' })).toThrow()
  })
  it('selects exact commands and optional leading mentions, never ordinary references', () => {
    expect(explicitKind('/yuer07 fix', agent)).toBe('command')
    expect(explicitKind('@sample-agent fix', agent)).toBeUndefined()
    expect(explicitKind('@Sample-Agent fix', agent, mixed)).toBe('mention')
    expect(explicitKind('/task\nfix', agent, mixed)).toBe('command')
    for (const text of ['@sample-agent2 fix', 'ask @sample-agent', '> /task fix', '/tasking fix',
      '/task   ', '/yuer07x fix', '/task fix <!-- dsh-superagent:notice -->']) {
      expect(explicitKind(text, agent, mixed)).toBeUndefined()
    }
  })
  it('supports a mention-only profile and rejects malformed profiles', () => {
    const mention = githubRules([], true, [])
    expect(explicitKind('/yuer07 fix', agent, mention)).toBeUndefined()
    expect(explicitKind('@sample-agent fix', agent, mention)).toBe('mention')
    expect(() => githubRules([], false, [])).toThrow()
    expect(() => githubRules(['not-a-command'], true, [])).toThrow()
    expect(() => githubRules(['/task'], false, ['missing-repository'])).toThrow()
  })
  it('keeps exclusions repository-scoped', () => {
    const deployment = { repository: repo, githubRules: mixed }
    expect(excluded(deployment, 42)).toBe(true)
    expect(excluded({ ...deployment, repository: 'example/other' }, 42)).toBe(false)
  })
  it('maps explicit requests into DSH policy inputs and never treats a bot as human', () => {
    const sample = { number: 68, title: 'Request', created_at: '2026-01-01T12:00:00Z',
      html_url: 'https://github.com/example/project/issues/68', user: { login: 'operator', type: 'User' } }
    const request = issueTrigger({ ...sample, body: '/task fix' }, agent, true, mixed)
    expect(request.addressed).toBe('mention')
    expect(request.human).toBe(true)
    expect(issueTrigger({ ...sample, body: '@sample-agent fix',
      user: { login: 'bot', type: 'Bot' } }, agent, true, mixed).human).toBe(false)
  })
  it('uses first enabled revision in either mode, independently of the OS', () => {
    const d = { repository: repo, cutoverAt: '2026-01-01T00:00:00Z' }
    for (const commandsOnly of [true, false]) {
      const at = '2026-01-02T00:00:00Z'
      const saved = { revision: 1, savedAt: at, settings: { paused: false, sources: { github: {
        enabled: true, config: { repository: repo, commandsOnly },
      } } } } as unknown as SettingsVersion
      expect(firstRelease(d, 1, () => saved)).toBe(at)
    }
  })
})
