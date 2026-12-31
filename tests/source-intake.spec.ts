import { expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, type Candidate } from '../src/core/index.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind, feishuTrigger } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { commentTrigger } from '../src/sources/github-trigger.ts'

function setup() {
  const settings = SettingsSchema.parse({
    sources: { feishu: { enabled: true, config: { chats: [{ chatId: 'oc_demo', listen: 'mentions' }], directMessages: true } },
      github: { enabled: true, config: { commandsOnly: true } } },
    policy: { sources: { feishu: { allowed: [{ id: 'ou_operator' }] }, github: { allowed: [{ id: 'operator' }] } } },
  })
  const scope = new SourceRegistry(() => settings)
  scope.register(feishuKind)
  scope.register(githubKind)
  const requests: Candidate[] = []
  const start = vi.fn()
  const engine = new Engine({ repo: new MemoryRepositories(), scope, policy: () => settingsPolicy(settings, scope),
    assessor: { request: candidate => { requests.push(candidate) } },
    executor: { start, deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
  return { engine, requests, start }
}

const event = { chat_id: 'oc_demo', message_id: 'om_demo', sender_type: 'user', sender_id: 'ou_operator',
  chat_type: 'group', mentions: [{ id: 'ou_bot' }], content: 'Update the guide', create_time: '1768000000000' }

it.each(['group', 'p2p'])('routes a listed Feishu %s request once without any GitHub metadata', chat_type => {
  const { engine, requests, start } = setup()
  const trigger = feishuTrigger({ ...event, chat_type, mentions: chat_type === 'group' ? event.mentions : [] }, 'ou_bot', 'cli_demo')!
  expect(engine.receive(trigger)).toBe('stored')
  expect(engine.receive(trigger)).toBe('duplicate')
  engine.evaluateDue()
  expect(requests).toHaveLength(1)
  expect(requests[0]?.strength).toBe('explicit')
  engine.decide(trigger.id, { kind: 'accept', evalId: requests[0]!.evalId, title: 'Guide', scope: 'docs', reason: 'requested' })
  expect(start).toHaveBeenCalledTimes(1)
})

it('ignores a self-echo, an unconfigured group and an unlisted direct sender', () => {
  const { engine, requests } = setup()
  expect(feishuTrigger({ ...event, sender_id: 'ou_bot' }, 'ou_bot', 'cli_demo')).toBeUndefined()
  expect(engine.receive(feishuTrigger({ ...event, chat_id: 'oc_other' }, 'ou_bot', 'cli_demo')!)).toBe('filtered')
  engine.receive(feishuTrigger({ ...event, chat_type: 'p2p', message_id: 'om_other', sender_id: 'ou_guest' }, 'ou_bot', 'cli_demo')!)
  engine.evaluateDue()
  expect(requests).toHaveLength(0)
})

it('evaluates a GitHub command comment without a thread creation proof', () => {
  const { engine, requests } = setup()
  const trigger = commentTrigger({ id: 90, user: { login: 'operator', type: 'User' }, body: '/yuer07 update docs',
    created_at: '2026-01-10T00:00:00Z' }, { number: 47, isPr: false }, 'conversation', 'worker', true)
  expect(engine.receive(trigger)).toBe('stored')
  engine.evaluateDue()
  expect(requests[0]?.strength).toBe('explicit')
})
