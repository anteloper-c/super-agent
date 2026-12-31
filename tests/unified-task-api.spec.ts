import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Store } from '../src/app/store.ts'
import { directTasks } from '../src/app/direct-tasks.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { sha256 } from '../src/app/task-clients.ts'
import { Engine } from '../src/core/index.ts'
import { privateSource, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { KV } from '../src/kv.ts'

// In-process route handlers, no sockets, CLI, model, agent, subprocess or real profile.
const fake = (id: string) => 'synthetic-test-only-credential-for-' + id
const route = { provider: 'demo', model: 'small' }
const full = ['create', 'read', 'message', 'stop', 'retry']
const ids = ['client-a', 'client-b', 'client-reader', 'client-manager']
const clients = ids.map((id, index) => ({ id, sha256: sha256(fake(id)), models: [{ alias: 'small', route }],
  permissions: index === 2 ? ['read'] : index === 3 ? ['read', 'read:any', 'stop:any'] : full }))
const body = { requestId: 'demo', title: 'Sample', instruction: 'Update the fictional guide',
  context: [{ type: 'text', content: 'Example only' }], execution: { model: 'small' }, metadata: { reference: 'demo' } }
const tasks = '/api/v1/tasks'
const old = '/orchestrator/api/tasks'
const cleanups: (() => void)[] = []
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn() })

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
function fixture(config = JSON.stringify(clients), legacy: string | undefined = sha256(fake('local'))) {
  const dir = mkdtempSync(join(tmpdir(), 'task-api-test-'))
  const file = join(dir, 'test.sqlite')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  function open(seed: boolean) {
    const store = new Store(file)
    let closed = false
    const close = () => { if (!closed) store.close(); closed = true }
    cleanups.push(close)
    if (seed) store.saveSettings({ paused: false, sources: { direct: { enabled: true, config: {} } },
      policy: { sources: { direct: { allowed: [...ids, 'local'].map(id => ({ id })) } } } })
    const sources = new SourceRegistry(() => store.settings())
    const executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
    const send = vi.fn()
    const engine = new Engine({ repo: store, scope: sources, privateSource,
      policy: () => settingsPolicy(store.settings(), sources), assessor: { request: vi.fn() }, executor,
      outbox: { send, status: () => undefined, withdraw: vi.fn() } })
    const host = { engine, sources, store, configured: () => true, lifetime: new AbortController().signal,
      receiveDirect: (t: Parameters<Engine['receive']>[0]) => engine.receive(t) }
    const direct = directTasks(host, legacy, config)
    const handlers = new Map<string, Handler>()
    type HostAuth = (facts: unknown) => string
    const policies = new Map<string, HostAuth | undefined>()
    const webServer = { host: '127.0.0.1', port: 3082,
      register: (r: { path: string; handler: Handler; auth?: HostAuth }) => {
        policies.set(r.path, r.auth)
        handlers.set(r.path, r.handler)
        return () => {}
      } }
    registerHttp({ webServer } as never, { ...host, direct, ready: Promise.resolve() } as unknown as HttpHost)
    async function call(path: string, data?: unknown, id = 'client-a', extra = {}) {
      const handler = handlers.get(path.startsWith('/api/') ? '/api/v1' : '/orchestrator')!
      let status = 0, json = ''
      const req = { url: path, method: data === undefined ? 'GET' : 'POST', headers: {
        'x-orchestrator-request': '1', host: '127.0.0.1:3082', 'content-type': 'application/json',
        authorization: 'Bearer ' + fake(id), ...extra },
        async *[Symbol.asyncIterator]() { if (data !== undefined) yield Buffer.from(JSON.stringify(data)) } }
      await handler(req as unknown as IncomingMessage, { writeHead: (code: number) => { status = code },
        end: (s: string) => { json = s } } as unknown as ServerResponse)
      return { status, body: JSON.parse(json) }
    }
    return { call, policies, engine, store, direct, executor, send, reopen() { close(); return open(false) } }
  }
  return open(true)
}

it('keeps legacy and v1 identities separate and rejects invalid grants and origins', async () => {
  const { call, store } = fixture()
  expect(fixture('invalid').direct).toBeUndefined()
  expect(fixture(JSON.stringify([clients[0], clients[0]])).direct).toBeUndefined()
  expect(fixture(JSON.stringify([{ ...clients[0], sha256: sha256(fake('local')) }])).direct).toBeUndefined()
  expect((await call(tasks, body, 'local')).status).toBe(401)
  expect((await call(old, body)).status).toBe(401)
  expect((await call(tasks, body, 'client-reader')).status).toBe(403)
  expect((await call(tasks, body, 'client-a', { origin: 'https://example.invalid' })).status).toBe(403)
  expect((await call(tasks, { ...body, actor: 'client-b' })).status).toBe(400)
  expect((await call(tasks, { ...body, execution: { model: 'not-listed' } })).status).toBe(403)
  expect((await call(tasks + '?limit=500')).status).toBe(400)
  expect(store.tickets.list()).toHaveLength(0)
  const legacy = await call(old, { requestId: 'legacy', text: 'Example' }, 'local')
  expect(legacy.status).toBe(201)
  expect((await call(old + '/' + legacy.body.taskId, undefined, 'local')).status).toBe(200)
  expect((await call(tasks + '/' + legacy.body.taskId)).status).toBe(404)
})

it('keeps ownership and per-client idempotency across reopening the temporary store', async () => {
  const h = fixture()
  const caps = await h.call('/api/v1/capabilities')
  expect(caps.body).toMatchObject({ clientId: 'client-a', models: ['default', 'small'] })
  expect(JSON.stringify(caps.body)).not.toContain(clients[0]!.sha256)
  const [a, dup] = await Promise.all([h.call(tasks, body), h.call(tasks, body)])
  expect([a.status, dup.status].sort()).toEqual([200, 201])
  expect(a.body.taskId).toBe(dup.body.taskId)
  expect(h.store.get(KV.taskModel(a.body.taskId))).toEqual(route)
  expect(h.executor.start).toHaveBeenCalledTimes(1)
  const b = await h.call(tasks, body, 'client-b')
  expect(b.body.taskId).not.toBe(a.body.taskId)
  const path = tasks + '/' + a.body.taskId
  for (const suffix of ['', '/result', '/events']) expect((await h.call(path + suffix, undefined, 'client-b')).status).toBe(404)
  for (const op of ['stop', 'messages', 'retry']) {
    const request = { requestId: op, ...op === 'messages' ? { text: 'example' } : {} }
    expect((await h.call(path + '/' + op, request, 'client-b')).status).toBe(404)
  }
  expect((await h.call(tasks)).body.tasks.map((t: { taskId: string }) => t.taskId)).toEqual([a.body.taskId])
  expect((await h.call(tasks + '?limit=1', undefined, 'client-manager')).body.nextOffset).toBe(1)
  const next = h.reopen()
  expect((await next.call(tasks, body)).body).toMatchObject({ taskId: a.body.taskId, reused: true })
  expect((await next.call(tasks, { ...body, metadata: {} })).status).toBe(409)
  expect((await next.call(path + '/stop', { requestId: 'halt' }, 'client-manager')).body.state).toBe('stopped')
  expect(next.executor.start).not.toHaveBeenCalled()
})

it('delivers an answer once, exposes milestones and results, and refuses new inputs after completion', async () => {
  const h = fixture()
  const created = await h.call(tasks, body)
  const id = created.body.taskId, path = tasks + '/' + id
  h.engine.assignmentStarted(id, created.body.assignment.id)
  h.engine.report(id, { state: 'blocked', summary: 'Question', question: 'Which colour?' })
  const answer = { requestId: 'answer', text: 'Green' }
  expect((await h.call(path + '/messages', answer)).body.question).toBeNull()
  expect((await h.call(path + '/messages', answer)).body.reused).toBe(true)
  expect((await h.call(path + '/messages', { ...answer, text: 'Blue' })).status).toBe(409)
  expect(h.executor.deliver).toHaveBeenCalledTimes(1)
  const ticket = h.store.tickets.get(id)!
  h.engine.inputsDelivered(id, created.body.assignment.id, ticket.undelivered)
  h.engine.report(id, { state: 'ready', summary: 'Updated' })
  expect((await h.call(path + '/result')).body).toMatchObject({ state: 'completed', report: { summary: 'Updated' } })
  const events = (await h.call(path + '/events')).body.events
  expect(events).toContainEqual(expect.objectContaining({ type: 'message' }))
  expect(JSON.stringify(events)).not.toContain('Green')
  expect((await h.call(path + '/messages', { ...answer, requestId: 'later' })).status).toBe(409)
  expect(h.send).not.toHaveBeenCalled()
})

it('retries only stalled work, deduplicates actions and respects revocation', async () => {
  const h = fixture()
  const { taskId, assignment } = (await h.call(tasks, body)).body
  const path = tasks + '/' + taskId
  const retry = { requestId: 'retry' }
  expect((await h.call(path + '/retry', retry)).status).toBe(409)
  h.engine.assignmentStarted(taskId, assignment.id)
  h.engine.report(taskId, { state: 'failed', summary: 'internal failure' })
  expect((await h.call(path + '/result')).body.report.summary).toBeNull()
  const next = await h.call(path + '/retry', retry)
  expect(next.body.assignment.id).not.toBe(assignment.id)
  expect((await h.call(path + '/retry', retry)).body.reused).toBe(true)
  expect(h.executor.start).toHaveBeenCalledTimes(2)
  const stop = { requestId: 'stop' }
  expect((await h.call(path + '/stop', stop)).body.state).toBe('stopped')
  expect((await h.call(path + '/stop', stop)).body.reused).toBe(true)
  expect((await h.call(path + '/retry', { requestId: 'again' })).status).toBe(409)
  h.store.saveSettings({ policy: { sources: { direct: { allowed: [] } } } })
  expect((await h.call(path)).status).toBe(403)
})

it('admits only a verified native v1 client without a DSH owner session', async () => {
  const { policies, call, store } = fixture()
  expect(policies.has('/orchestrator')).toBe(true)
  expect(policies.get('/orchestrator')).toBeUndefined()
  const auth = policies.get('/api/v1')!
  const facts = (id = 'client-a') => ({ transport: 'http', socket: { remoteAddress: '127.0.0.1' },
    url: new URL('http://127.0.0.1:3082/api/v1/capabilities'),
    headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1', authorization: 'Bearer ' + fake(id) } })
  const good = facts()
  expect(auth(good)).toBe('anonymous')
  expect((await call(good.url.pathname)).status).toBe(200)
  expect(auth(facts('wrong'))).toBe('required')
  expect(auth(facts('local'))).toBe('required')
  expect(auth({ ...good, headers: { ...good.headers, authorization: undefined } })).toBe('required')
  expect((await call(tasks, undefined, 'wrong'))).toMatchObject({ status: 401 })
  expect(auth({ ...good, headers: { ...good.headers, origin: 'https://elsewhere.example' } })).toBe('deny')
  expect(auth({ ...good, headers: { ...good.headers, host: 'localhost:9999' } })).toBe('deny')
  expect(auth({ ...good, headers: { ...good.headers, 'x-orchestrator-request': undefined } })).toBe('deny')
  expect(auth({ ...good, socket: { remoteAddress: '192.0.2.1' } })).toBe('deny')
  expect(auth({ ...good, url: new URL('http://127.0.0.1:3082/orchestrator/api/state') })).toBe('deny')
  store.saveSettings({ ...store.settings(), policy: { sources: { direct: { allowed: [] } } } })
  expect(auth(good)).toBe('deny')
  expect((await call(good.url.pathname)).status).toBe(403)
})
