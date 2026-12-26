import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { issueTrigger } from '../src/sources/github-trigger.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const token = 'fictional-client-for-isolated-tests-only'
const digest = createHash('sha256').update(token).digest('hex')
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
const request = { requestId: 'sample-note-1', text: 'Fix the label on the fictional widget.' }
let host: Host | undefined
afterEach(async () => {
  try { await host?.stop() } finally { host = undefined; vi.unstubAllEnvs() }
})

async function start(verifier = digest, allow = true) {
  vi.stubEnv('DSH_SUPERAGENT_DIRECT_TOKEN_SHA256', verifier)
  const h = host = await startRuntime()
  if (allow) {
    const policy = h.runtime.store.settings().policy
    policy.sources.direct = { allowed: [{ id: 'local' }], admission: {} }
    await h.runtime.settings.save('policy', policy, 0, 'panel')
  }
  const post = (body: unknown = request) => h.api('POST', 'tasks', body, headers)
  const get = (id: string) => h.api('GET', `tasks/${id}`, undefined, headers)
  return Object.assign(h, { post, get })
}

it.each(['', 'malformed'])('keeps tasks disabled for verifier "%s"', async verifier => {
  const h = await start(verifier, false)
  expect(h.runtime.sources.kind('direct')).toBeUndefined()
  expect((await h.post()).status).toBe(404)
  expect((await h.get('anything')).status).toBe(404)
})

it('requires the local identity on the source allowlist in addition to the token', async () => {
  const h = await start(digest, false)
  expect((await h.post()).status).toBe(403)
  expect((await h.get('anything')).status).toBe(403)
  expect(h.runtime.store.threads.list()).toEqual([])
})

it('preserves origin checks, authorizes reads and writes and rejects client authority or invalid bodies', async () => {
  const h = await start()
  for (const [method, path] of [['POST', 'tasks'], ['GET', 'tasks/abc']] as const) {
    expect((await h.api(method, path, request)).status).toBe(401)
    for (const [name, value] of Object.entries({ origin: 'app://obsidian.md', host: 'elsewhere.invalid', 'x-orchestrator-request': '0' })) {
      expect((await h.api(method, path, request, { ...headers, [name]: value })).status).toBe(403)
    }
    expect((await h.api(method, path, request, { ...headers, authorization: headers.authorization + 'x' })).status).toBe(401)
    expect((await h.api(method, path + '?token=bad', request, headers)).status).toBe(400)
  }
  expect((await h.api('POST', 'tasks', request, { authorization: headers.authorization })).status).toBe(415)
  for (const body of [{}, { text: 'no id' }, { ...request, actor: 'alice' }, { ...request, repository: 'org/repo' },
    { ...request, requestId: '../a' }, { ...request, text: '  ' }, { ...request, text: 'a'.repeat(32001) },
    { ...request, text: 'x'.repeat(132000) }]) expect((await h.post(body)).status).toBe(400)
  expect((await h.get('0'.repeat(32))).status).toBe(404)
  expect(h.runtime.store.tickets.list()).toEqual([])
  await h.runtime.settings.save('source:direct', { enabled: false, config: {} }, 0, 'panel')
  expect((await h.post()).status).toBe(403)
})

it('commits one queued launch across simultaneous requests, reopens SQLite, then reports actual worker results', async () => {
  const h = await start()
  await h.runtime.settings.pause(true, 'panel')
  const replies = await Promise.all([h.post(), h.post()])
  expect(replies.map(r => r.status).sort()).toEqual([200, 201])
  const id = String(replies[0]!.body.taskId)
  for (const reply of replies) expect(reply.body).toMatchObject({ taskId: id, state: 'working/queued', paused: true,
    reused: reply.status === 200, assignment: { state: 'pending' }, report: null, ended: null })
  expect((await h.post({ ...request, text: request.text + ' ' })).status).toBe(409)
  expect(h.runtime.store.tickets.list()).toHaveLength(1)
  expect(h.runtime.effects.pending('launch')).toBe(true)
  expect(h.runtime.effects.pending('assessment')).toBe(false)
  expect(h.relays(`worker-${id}`)).toEqual([])
  const next = await h.restart()
  expect(await h.post()).toMatchObject({ status: 200, body: { taskId: id, reused: true } })
  expect((await h.get(id)).body).toMatchObject({ state: 'working/queued', paused: true })
  await next.settings.pause(false, 'panel')
  await next.idle()
  const session = `worker-${id}`
  expect(h.relays(session)).toEqual([expect.objectContaining({ trigger: expect.objectContaining({ text: request.text, from: 'local' }) })])
  expect((await h.get(id)).body).toMatchObject({ state: 'working', assignment: { state: 'running' }, paused: false, report: null })
  const ticket = next.store.tickets.get(id)!
  expect(ticket).toMatchObject({ channels: [], mandate: { strength: 'explicit', actor: { source: 'direct', id: 'local' } } })
  expect(JSON.stringify([ticket, next.store.triggers.get(ticket.origin.triggerId), h.relays(session)])).not.toContain(token)
  await h.runTool(session, 'orchestrator_report', { state: 'progress', summary: 'Checking', human_action: 'Which label?' })
  expect((await h.get(id)).body).toMatchObject({ state: 'person/answer', question: 'Which label?', ended: null })
  await h.runTool(session, 'orchestrator_report', { state: 'ready', summary: 'Fixed the widget label.' })
  expect((await h.get(id)).body).toMatchObject({ state: 'completed', question: null, ended: { outcome: 'completed' },
    report: { state: 'ready', summary: 'Fixed the widget label.' } })
  next.engine.reevaluate(ticket.origin.triggerId)
  await next.pump()
  expect(await h.post()).toMatchObject({ status: 200, body: { taskId: id, state: 'completed', reused: true } })
  expect(next.store.receipts.waiting()).toEqual([])
  expect(h.relays(session)).toHaveLength(1)
})

it('rolls back after queue insertion, hides internal errors and allows a clean retry', async () => {
  const h = await start()
  const { store, executor, effects } = h.runtime
  vi.spyOn(h.runtime, 'configured').mockReturnValueOnce(false)
  expect((await h.post()).status).toBe(503)
  const original = executor.start.bind(executor)
  vi.spyOn(executor, 'start').mockImplementationOnce((...args) => { original(...args); throw new Error('private failure') })
  expect(await h.post()).toEqual({ status: 500, body: { error: 'internal_error' } })
  expect(store.threads.list()).toEqual([])
  expect(store.tickets.list()).toEqual([])
  expect(effects.pending('launch')).toBe(false)
  expect((await h.post()).status).toBe(201)
  await h.runtime.idle()
})

it('shows a failure until a real retry and distinguishes PR review from completion', async () => {
  const h = await start()
  const id = String((await h.post()).body.taskId)
  await h.runtime.idle()
  const { engine } = h.runtime
  engine.report(id, { state: 'failed', summary: 'Fixture failure' })
  expect((await h.post()).body).toMatchObject({ taskId: id, state: 'person/failed', report: { summary: 'Fixture failure' } })
  await h.runtime.settings.pause(true, 'panel')
  engine.retryTicket(id)
  expect((await h.get(id)).body).toMatchObject({ state: 'working/queued', report: null })
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.idle()
  const pr = { source: 'github', id: '17' }
  engine.bindThread(id, pr, true)
  engine.report(id, { state: 'ready', summary: 'Review PR 17' })
  expect((await h.get(id)).body).toMatchObject({ state: 'person/review', prNumber: 17, ended: null })
  engine.threadClosed(pr, 'closed', new Date().toISOString())
  expect((await h.get(id)).body).toMatchObject({ state: 'closed', ended: { outcome: 'closed' } })
})

it('keeps GitHub Issue intake and its acknowledgement separate from direct lookups', async () => {
  const h = await start()
  const issue = issueTrigger({ number: 4, title: 'Example', body: '@agent-bot fix label', user: { login: 'alice', type: 'User' },
    created_at: new Date().toISOString(), html_url: 'https://example.invalid/issues/4' }, 'agent-bot')
  const { ticket } = await h.acceptedTicket(issue)
  expect(ticket.channels[0]?.source).toBe('github')
  expect((await h.get(ticket.id)).status).toBe(404)
  expect((await h.post()).status).toBe(201)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
})
