import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { commentTrigger, issueTrigger } from '../src/sources/github-trigger.ts'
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
  engine.report(id, { state: 'failed', summary: 'Fixture failure', question: 'Old question?' })
  expect((await h.post()).body).toMatchObject({ taskId: id, state: 'person/answer', question: 'Old question?' })
  const attention = h.runtime.store.tickets.get(id)!.attention!
  await h.runtime.settings.pause(true, 'panel')
  engine.retryTicket(id)
  expect((await h.get(id)).body).toMatchObject({ state: 'working/queued', report: null, question: null })
  const retried = h.runtime.store.tickets.get(id)!
  expect(retried.attention).toBeUndefined()
  // Model a retry stored by the previous version while the executor was paused.
  h.runtime.store.tickets.save({ ...retried, attention })
  expect((await h.post()).body).toMatchObject({ state: 'working/queued', report: null, question: null })
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.idle()
  engine.report(id, { state: 'progress', summary: 'Working again' })
  expect((await h.get(id)).body).toMatchObject({ state: 'working', question: null })
  engine.report(id, { state: 'progress', summary: 'Reviewing', question: 'New question?' })
  engine.report(id, { state: 'progress', summary: 'More progress' })
  expect((await h.get(id)).body).toMatchObject({ state: 'person/answer', question: 'New question?' })
  const pr = { source: 'github', id: '17' }
  engine.bindThread(id, pr, true)
  engine.report(id, { state: 'ready', summary: 'Review PR 17' })
  expect((await h.get(id)).body).toMatchObject({ state: 'person/review', prNumber: 17, ended: null })
  engine.threadClosed(pr, 'closed', new Date().toISOString())
  expect((await h.get(id)).body).toMatchObject({ state: 'closed', ended: { outcome: 'closed' } })
  const followup = issueTrigger({ number: 17, title: 'Follow-up', body: '@agent-bot check the label', user: { login: 'alice', type: 'User' },
    created_at: new Date().toISOString(), html_url: 'https://example.invalid/issues/17' }, 'agent-bot')
  h.runtime.receive(followup)
  await h.runtime.idle()
  expect((await h.get(id)).body).toMatchObject({ taskId: id, ended: null, assignment: { state: 'running' }, report: null })
  engine.stopTicket(id, 'Operator-only note')
  expect((await h.get(id)).body.ended).toEqual({ outcome: 'stopped', by: 'human', at: expect.any(String) })
})

it('keeps GitHub Issue intake and its acknowledgement separate from direct lookups', async () => {
  const h = await start()
  const issue = issueTrigger({ number: 4, title: 'Example', body: '@agent-bot fix label', user: { login: 'alice', type: 'User' },
    created_at: new Date().toISOString(), html_url: 'https://example.invalid/issues/4' }, 'agent-bot')
  const { ticket } = await h.acceptedTicket(issue)
  expect(ticket.channels[0]?.source).toBe('github')
  expect((await h.get(ticket.id)).status).toBe(404)
  const direct = await h.post()
  expect(direct.status).toBe(201)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
  const id = h.runtime.store.tickets.get(String(direct.body.taskId))!.origin.triggerId
  const worker = `worker-${ticket.id}`
  expect(await h.runTool(worker, 'orchestrator_read', { resource: `trigger/${issue.id}` })).toMatchObject({ text: issue.text })
  await expect(h.runTool(worker, 'orchestrator_thread_follow', { thread: `direct:${id}`, reason: 'Context' })).rejects.toThrow()
  await expect(h.runTool(worker, 'orchestrator_read', { resource: `trigger/${id}` })).rejects.toThrow()
})

it('keeps direct requests private across worker subscriptions and legacy links', async () => {
  const h = await start()
  const owner = String((await h.post()).body.taskId)
  const other = String((await h.post({ requestId: 'other', text: 'Another task' })).body.taskId)
  await h.runtime.idle()
  const { store, engine } = h.runtime
  const id = store.tickets.get(owner)!.origin.triggerId
  const thread = `direct:${id}`
  const read = (ticket: string, resource: string) => h.runTool(`worker-${ticket}`, 'orchestrator_read', { resource })
  const follow = (target: string) => h.runTool(`worker-${other}`, 'orchestrator_thread_follow', { thread: target, reason: 'Context' })
  expect(await read(owner, `trigger/${id}`)).toMatchObject({ text: request.text })
  expect(await read(owner, `thread/${thread}`)).toMatchObject({ thread })
  expect(await follow('github:22')).toEqual({ followed: true, thread: 'github:22' })
  await expect.soft(follow(thread)).rejects.toThrow()
  await expect.soft(read(other, `thread/${thread}`)).rejects.toThrow()
  await expect.soft(read(other, `trigger/${id}`)).rejects.toThrow()
  await expect(follow('direct:future')).rejects.toThrow()
  expect(store.threads.get('direct:future')).toBeUndefined()
  expect(() => engine.attach(other, id)).toThrow()
  expect(() => engine.bindThread(other, { source: 'direct', id }, false)).toThrow()
  expect(store.threads.get(thread)?.subscriptions).toEqual([owner])

  // A previous build may already have stored the unauthorized subscription or attachment.
  const old = store.threads.get(thread)!
  store.threads.save({ ...old, subscriptions: [owner, other], context: [other] })
  const ticket = store.tickets.get(other)!
  store.tickets.save({ ...ticket, follows: [{ thread, own: false }],
    inputs: [{ kind: 'trigger', id: 'old', at: ticket.createdAt, triggerId: id }] })
  for (const resource of [`thread/${thread}`, `trigger/${id}`, `event/${id}`, `ticket/${other}/input/old`]) {
    await expect(read(other, resource)).rejects.toThrow()
  }
})

/** Simulate an attachment queued by a host predating private thread ownership, with a prior delivery failure. */
async function legacyHead() {
  const h = await start()
  const user = { login: 'alice', type: 'User' }
  const issue = issueTrigger({ number: 33, title: 'Widget', body: '@agent-bot check label', user,
    created_at: new Date().toISOString(), html_url: 'https://example.invalid/issues/33' }, 'agent-bot')
  const { ticket, sessionId } = await h.acceptedTicket(issue)
  const owner = String((await h.post()).body.taskId)
  await h.runtime.idle()
  const { store, engine } = h.runtime
  const id = ticket.id, triggerId = store.tickets.get(owner)!.origin.triggerId
  const current = () => h.runtime.store.tickets.get(id)!
  const comment = (n: number) => commentTrigger({ id: n, user, body: `@agent-bot follow-up ${n}` },
    { number: 33, isPr: false }, 'conversation', 'agent-bot')
  const messages = () => h.deliveries.mock.calls.flatMap(([call]) => call.sessionId === sessionId ? [call.text] : [])
  engine.report(id, { state: 'waiting', summary: 'Idle' })
  await h.runtime.settings.pause(true, 'panel')
  const thread = store.threads.get(`direct:${triggerId}`)!
  const disposition = store.triggers.disposition(triggerId)!
  const at = new Date().toISOString()
  store.threads.save({ ...thread, subscriptions: [owner, id] })
  store.triggers.saveDisposition(triggerId, { ...disposition, fanout: [id] })
  store.tickets.save({ ...current(), inputs: [{ id: 'old', kind: 'trigger', triggerId, at, human: true, note: 'private note' }],
    undelivered: ['old'], delivery: { error: 'previous refusal', at } })
  h.deliveries.mockClear()
  return { h, id, owner, triggerId, sessionId, current, comment, messages }
}

it('rejects a foreign direct head on restart without delivering it or stalling subsequent Issue comments', async () => {
  const { h, id, owner, triggerId, sessionId, current, comment, messages } = await legacyHead()
  const one = comment(1), two = comment(2)
  h.runtime.receive(one)
  h.runtime.receive(two)
  await h.runtime.idle()
  expect(current().undelivered).toHaveLength(3)
  await h.restart()
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.idle()
  expect(current().undelivered).toEqual([])
  expect(current().delivery).toBeUndefined()
  expect(h.runtime.effects.pending('delivery', id)).toBe(false)
  expect(messages()).toEqual([expect.stringContaining(one.text), expect.stringContaining(two.text)])
  expect(messages().join('')).not.toContain(request.text)
  expect(messages().join('')).not.toContain('private note')
  expect(current().inputs.some(item => item.id === 'old')).toBe(false)
  expect(current().rejectedInputs).toEqual([{ id: 'old', at: expect.any(String), reason: 'foreignPrivateTrigger' }])
  expect(h.runtime.store.triggers.disposition(triggerId)?.fanout).not.toContain(id)
  for (const resource of [`thread/direct:${triggerId}`, `trigger/${triggerId}`, `ticket/${id}/input/old`]) {
    await expect(h.runTool(sessionId, 'orchestrator_read', { resource })).rejects.toThrow()
  }
  expect((await h.post()).body).toMatchObject({ taskId: owner, reused: true })
  h.step(sessionId)
  await h.runtime.idle()
  await h.restart()
  await h.runtime.idle()
  expect(current().undelivered).toEqual([])
  expect(messages().filter(text => text.includes('follow-up'))).toHaveLength(2)
  expect(messages().join('')).not.toContain(request.text)
})

it('retires a lone foreign input after operator retry without reporting a successful delivery', async () => {
  const { h, id, current, comment, messages } = await legacyHead()
  h.runtime.engine.retryTicket(id)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.idle()
  expect(current().undelivered).toEqual([])
  expect(current().delivery).toBeUndefined()
  expect(current().assignments.at(-1)?.deliveredAt).toBeUndefined()
  expect(current().rejectedInputs).toHaveLength(1)
  expect(h.runtime.effects.pending('delivery', id)).toBe(false)
  expect(messages().join('')).not.toContain(request.text)
  const next = comment(3)
  h.runtime.receive(next)
  await h.runtime.idle()
  expect(messages().filter(text => text.includes(next.text))).toHaveLength(1)
})

it('guards rejection by assignment and head, rolls it back atomically and still retries ordinary delivery failures', async () => {
  const { h, id, triggerId, sessionId, current, comment, messages } = await legacyHead()
  const { store, engine, settings } = h.runtime
  const next = comment(4)
  h.runtime.receive(next)
  const before = current(), assignment = before.assignments.at(-1)!.id
  const disposition = store.triggers.disposition(triggerId)
  expect(engine.rejectForeignInput(id, 'stale', 'old')).toBe(false)
  expect(engine.rejectForeignInput(id, assignment, before.undelivered[1]!)).toBe(false)
  expect(() => store.atomic(() => {
    expect(engine.rejectForeignInput(id, assignment, 'old')).toBe(true)
    throw new Error('fixture rollback')
  })).toThrow('fixture rollback')
  expect(current()).toEqual(before)
  expect(store.triggers.disposition(triggerId)).toEqual(disposition)

  h.agents.get(sessionId)!.steer.mockImplementationOnce(() => { throw new Error('temporary fixture failure') })
  await settings.pause(false, 'panel')
  await h.runtime.idle()
  expect(current().delivery?.error).toContain('temporary fixture failure')
  expect(current().undelivered).toEqual(before.undelivered.slice(1))
  expect(engine.rejectForeignInput(id, assignment, current().undelivered[0]!)).toBe(false)
  expect(h.runtime.effects.pending('delivery', id)).toBe(true)
  store.db.prepare("UPDATE effect SET due = 0 WHERE kind = 'delivery' AND key = ?").run(id)
  await h.runtime.effects.idle('delivery')
  expect(messages()).toEqual([expect.stringContaining(next.text)])
  expect(current().delivery).toBeUndefined()
  expect(current().rejectedInputs).toHaveLength(1)
})

it('does not publish executor diagnostics through either a poll or a replay', async () => {
  const h = await start()
  const detail = 'private fixture path /internal/example'
  h.controller.create.mockRejectedValueOnce(new Error(detail))
  const id = String((await h.post()).body.taskId)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(id)?.assignments.at(-1)?.report?.summary).toContain(detail)
  for (const response of [await h.get(id), await h.post()]) {
    expect(JSON.stringify(response)).not.toContain(detail)
    expect(response.body).toMatchObject({ state: 'person/failed', report: { state: 'failed', summary: null } })
  }
  h.runtime.engine.report(id, { state: 'waiting', summary: detail })
  expect((await h.get(id)).body.report).toMatchObject({ state: 'waiting', summary: null })
})

it('fails closed for legacy direct policies saved without the registered source schema', async () => {
  const h = await start()
  const id = String((await h.post()).body.taskId)
  await h.runtime.idle()
  const { store } = h.runtime
  const settings = store.settings()
  const pointer = KV.settings.version(store.get(KV.settings.revision)!)
  const saved = store.get(pointer)!
  const grants = [[{ id: 'LOCAL' }], [{ id: ' local ' }], [{ id: 'local' }, { id: 'local' }], [{ id: 'local', name: 'alias' }],
    [{ id: 'local' }, { id: 'other' }]].map(allowed => ({ allowed, admission: {} }))
  grants.push({ allowed: [{ id: 'local' }], admission: { direct: { unlistedAddressed: 'explicit' } } })
  for (const direct of grants) {
    const policy = { ...settings.policy, sources: { ...settings.policy.sources, direct } }
    await expect(h.runtime.settings.save('policy', policy, store.blockRevision('policy'), 'panel')).rejects.toThrow()
    store.set(pointer, { ...saved, settings: { ...settings, policy } })
    expect.soft((await h.get(id)).status).toBe(403)
    expect.soft((await h.post()).status).toBe(403)
    expect.soft((await h.post({ ...request, requestId: 'fresh' })).status).toBe(403)
  }
  store.set(pointer, saved)
  expect((await h.get(id)).status).toBe(200)
  expect(store.tickets.list()).toHaveLength(1)
})

it('bounds concurrent body buffers and releases the slots after bad input', async () => {
  const h = await start()
  const replies = await Promise.all(Array.from({ length: 9 }, () => h.post({})))
  expect(replies.filter(reply => reply.status === 400)).toHaveLength(8)
  expect(replies.find(reply => reply.status === 429)?.body).toEqual({ error: 'busy' })
  expect((await h.post()).status).toBe(201)
  await h.runtime.idle()
})

it('bounds paused intake across restarts without charging retries or blocking reads', async () => {
  const h = await start()
  await h.runtime.settings.pause(true, 'panel')
  const first = await h.post()
  for (let i = 1; i < 16; i++) expect((await h.post({ ...request, requestId: `job-${i}` })).status).toBe(201)
  await h.restart()
  const extra = { ...request, requestId: 'extra' }
  const results = await Promise.all([h.post(extra), h.post(), h.get(String(first.body.taskId)), h.post({ ...request, text: 'changed' })])
  expect(results.map(item => item.status)).toEqual([429, 200, 200, 409])
  expect(h.runtime.store.threads.list()).toHaveLength(16)
  h.runtime.engine.stopTicket(String(first.body.taskId))
  expect((await h.post(extra)).status).toBe(201)
})

it('counts retained requests even after work has ended', async () => {
  const h = await start()
  const id = String((await h.post()).body.taskId)
  await h.runtime.idle()
  const { store, engine } = h.runtime
  engine.stopTicket(id)
  const original = store.triggers.get(store.tickets.get(id)!.origin.triggerId)!
  store.atomic(() => {
    for (let i = 1; i < 4096; i++) {
      const key = `fixture-${i}`
      store.triggers.save({ ...original, id: key, threads: [{ source: 'direct', id: key }] })
    }
  })
  expect(await h.post({ ...request, requestId: 'extra' })).toMatchObject({ status: 429, body: { error: 'retention_limit' } })
  expect((await h.post()).status).toBe(200)
}, 15_000)

it('includes serialized UTF-8 bytes and active assignments when enforcing capacity', async () => {
  const h = await start()
  await h.runtime.settings.pause(true, 'panel')
  const id = String((await h.post()).body.taskId)
  const { store } = h.runtime
  const ticket = store.tickets.get(id)!
  const first = store.triggers.get(ticket.origin.triggerId)!
  const usage = store.read.directUsage()
  expect(usage).toEqual({ retained: 1, bytes: Buffer.byteLength(JSON.stringify(first)), open: 1, pending: 1 })
  const read = vi.spyOn(store.read, 'directUsage')
  read.mockReturnValueOnce({ ...usage, bytes: 16 * 1024 * 1024 - 2000 })
  expect(await h.post({ requestId: 'large', text: '例'.repeat(1000) })).toMatchObject({ status: 429, body: { error: 'retention_limit' } })
  store.atomic(() => {
    for (let i = 1; i < 64; i++) store.tickets.save({ ...ticket, id: `open-${i}`,
      assignments: [{ ...ticket.assignments[0]!, state: 'running' }] })
  })
  expect(await h.post({ ...request, requestId: 'extra' })).toMatchObject({ status: 429, body: { error: 'queue_full' } })
  expect(store.read.directUsage()).toEqual({ ...usage, open: 64 })
})
