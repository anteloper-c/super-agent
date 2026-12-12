/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { cancelled, stopBackground, stopSubagents, untilQuiet } from '../src/executor/background.ts'
import { jobRegistry } from './fixtures/host.ts'

/** A context with DSH's job registry and subagents, and an idle worker agent with one live subagent, `child-1`. */
function setup(waitForChildren: (agent: Agent) => Promise<boolean>, drainChildren: () => Promise<void> = async () => {}) {
  const jobs = jobRegistry()
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const children: { id: string; mode?: string }[] = [{ id: 'child-1' }]
  const live = new Set(['child-1'])
  const listeners = new Set<(child: { id: string }) => void>()
  const subagents = { waitForChildren: vi.fn(waitForChildren), listChildren: vi.fn(async () => children), drainChildren: vi.fn(drainChildren) }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const events = {
    on: (event: string, listener: (child: { id: string }) => void) => {
      expect(event).toBe('subagent/end')
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const ctx = {
    ...events,
    get: (name: string) => services[name],
    agents: { get: (id: string) => id === agent.id || live.has(id) ? agent : undefined },
  } as unknown as Context
  const settle = (id: string) => {
    live.delete(id)
    agent.status = 'running'
    for (const listener of listeners) listener({ id })
  }
  return { ctx, agent, jobs, subagents, children, live, listeners, settle }
}

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, jobs } = setup(async () => {
    // The job settles meanwhile, and its end wakes the worker.
    jobs.end(id); (agent as { status: string }).status = 'running'
    return false
  })
  const id = jobs.run('worker-t1')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false)
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  let joining!: () => void
  const joined = new Promise<void>(resolve => { joining = resolve })
  const { ctx, agent } = setup(() => { joining(); return new Promise(() => {}) })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  // The host stops while the wait for its subagents runs.
  await joined
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks at the jobs only when one ends, not at each output of a noisy one', async () => {
  const { ctx, agent, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = jobs.service.list.mock.calls.length
  for (let line = 0; line < 100; line++) jobs.output(id)
  expect(jobs.service.list.mock.calls.length).toBe(looked)
  jobs.end(id)
  expect(await quiet).toBe(true)
})

it('joins a worker\'s subagents once for the looks that wait on them, as DSH cannot cancel the join', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForChildren).toHaveBeenCalledTimes(1)
})

it('reports a release that does not end within 10 seconds, and cancels the worker', async () => {
  const { ctx, agent } = setup(async () => false, () => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).finally(() => { stopped = true })
    const failure = expect(stopping).rejects.toThrow('Releasing the subagents of worker-t1 timed out after 10000 ms')
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await failure
  } finally { vi.useRealTimers() }
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('releases both local agents and external executions, preserving the inbox when requested', async () => {
  const { ctx, agent, subagents, children, settle, listeners } = setup(async () => false)
  children.push({ id: 'codex-1', mode: 'external' }, { id: 'ended-local', mode: 'continuable' })
  subagents.drainChildren.mockImplementation(async () => {
    settle('child-1')
    settle('codex-1')
  })
  await stopSubagents(ctx, agent, true)
  expect(subagents.drainChildren).toHaveBeenCalledWith(agent, ['child-1', 'codex-1'])
  expect(agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' }, { keepInbox: true })
  expect(cancelled.has(agent)).toBe(true)
  expect(listeners.size).toBe(0)
})

it('releases an external execution with no local Agent and cancels its result turn after cleanup', async () => {
  const { ctx, agent, subagents, children, live, settle, listeners } = setup(async () => false)
  children.splice(0, children.length, { id: 'codex-1', mode: 'external' })
  live.clear()
  const cleanup = Promise.withResolvers<void>()
  subagents.drainChildren.mockImplementation(async () => {
    await cleanup.promise
    settle('codex-1')
  })
  const stopping = stopSubagents(ctx, agent)
  await vi.waitFor(() => { expect(subagents.drainChildren).toHaveBeenCalledWith(agent, ['codex-1']) })
  expect(agent.cancel).not.toHaveBeenCalled()
  cleanup.resolve()
  await stopping
  expect(agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' }, { keepInbox: false })
  expect(cancelled.has(agent)).toBe(true)
  expect(listeners.size).toBe(0)
})

it('does not cancel a worker for historical children or an unrelated external settlement', async () => {
  const { ctx, agent, subagents, children, live, settle, listeners } = setup(async () => false)
  children.push({ id: 'ended-codex', mode: 'external' })
  live.clear()
  subagents.drainChildren.mockImplementation(async () => { settle('another-workers-codex') })
  await stopSubagents(ctx, agent)
  expect(subagents.drainChildren).toHaveBeenCalledWith(agent, ['ended-codex'])
  expect(agent.cancel).not.toHaveBeenCalled()
  expect(cancelled.has(agent)).toBe(false)
  expect(listeners.size).toBe(0)
})

it('observes an external child that settles while its catalog is being read', async () => {
  const { ctx, agent, subagents, children, live, settle, listeners } = setup(async () => false)
  children.splice(0, children.length, { id: 'codex-1', mode: 'external' })
  live.clear()
  subagents.listChildren.mockImplementationOnce(async () => {
    await Promise.resolve()
    settle('codex-1')
    return children
  })
  await stopSubagents(ctx, agent)
  expect(agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' }, { keepInbox: false })
  expect(listeners.size).toBe(0)
})

it('removes the lifecycle observer when reading the catalog fails', async () => {
  const { ctx, agent, subagents, listeners } = setup(async () => false)
  const failure = new Error('catalog unavailable')
  subagents.listChildren.mockRejectedValueOnce(failure)
  await expect(stopSubagents(ctx, agent)).rejects.toBe(failure)
  expect(subagents.drainChildren).not.toHaveBeenCalled()
  expect(agent.cancel).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})

it('stops shell jobs and the external result turn while surfacing an external cleanup failure', async () => {
  const { ctx, agent, jobs, subagents, children, live, settle, listeners } = setup(async () => false)
  children.splice(0, children.length, { id: 'codex-1', mode: 'external' })
  live.clear()
  const failure = new Error('ACTIVATION_TEARDOWN_FAILED: codex disposal failed')
  subagents.drainChildren.mockImplementation(async () => { settle('codex-1'); throw failure })
  const job = jobs.run(agent.id)
  await expect(stopBackground(ctx, agent.id, 'stopped')).rejects.toMatchObject({
    message: `Stopping the background work of ${agent.id} failed`, errors: [failure],
  })
  expect(jobs.service.kill).toHaveBeenCalledWith(job, agent.id, 'stopped')
  expect(jobs.released).toBe(1)
  expect(agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' }, { keepInbox: false })
  expect(listeners.size).toBe(0)
})

it('removes the external observer and surfaces a drain rejection before any settlement', async () => {
  const { ctx, agent, subagents, children, live, listeners } = setup(async () => false)
  children.splice(0, children.length, { id: 'codex-1', mode: 'external' })
  live.clear()
  const failure = new Error('UNAUTHORIZED')
  subagents.drainChildren.mockRejectedValueOnce(failure)
  await expect(stopSubagents(ctx, agent)).rejects.toBe(failure)
  expect(agent.cancel).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})

it('reports an external release timeout and removes its lifecycle observer', async () => {
  const { ctx, agent, children, live, listeners } = setup(async () => false, () => new Promise(() => {}))
  children.splice(0, children.length, { id: 'codex-1', mode: 'external' })
  live.clear()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const failure = expect(stopSubagents(ctx, agent)).rejects.toThrow('Releasing the subagents of worker-t1 timed out')
    await vi.advanceTimersByTimeAsync(10_000)
    await failure
  } finally { vi.useRealTimers() }
  expect(agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' }, { keepInbox: false })
  expect(listeners.size).toBe(0)
})

it('preserves both cleanup and parent cancellation failures', async () => {
  const { ctx, agent, subagents } = setup(async () => false)
  const releaseFailure = new Error('release failed'), cancelFailure = new Error('cancel failed')
  subagents.drainChildren.mockRejectedValueOnce(releaseFailure)
  agent.cancel.mockImplementationOnce(() => { throw cancelFailure })
  await expect(stopSubagents(ctx, agent)).rejects.toMatchObject({ errors: [releaseFailure, cancelFailure] })
})

it('reports a parent result turn that does not become idle after cancellation', async () => {
  const { ctx, agent } = setup(async () => false)
  agent.whenIdle = () => new Promise(() => {})
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const failure = expect(stopSubagents(ctx, agent)).rejects.toThrow('Stopping the subagent result turn of worker-t1 timed out')
    await vi.advanceTimersByTimeAsync(10_000)
    await failure
  } finally { vi.useRealTimers() }
})

it.each(['active', 'plugin', 'host'] as const)('drains available external children with a real Cordis %s context', async kind => {
  const { ctx: fixture, agent, children, live, subagents } = setup(async () => false)
  children.splice(0, children.length, { id: 'codex-1', mode: 'external' })
  live.clear()
  const root = new Context(), scope = root.isolate('subagents')
  scope.reflect.provide('subagents', subagents)
  scope.reflect.provide('agents', fixture.agents)
  const carrier = { [Context.filter]: (listener: Context) => listener[Context.isolate].subagents === scope[Context.isolate].subagents }
  subagents.drainChildren.mockImplementation(async () => {
    agent.status = 'running'
    root.events.emit(carrier, 'subagent/end', { id: 'codex-1' })
  })
  const stopped = Promise.withResolvers<void>()
  let pluginContext!: Context
  const plugin = await scope.plugin({ name: 'background-stop', inject: ['agents', 'subagents'], apply(ctx: Context) {
    pluginContext = ctx
    if (kind === 'active') return
    ctx.effect(() => async () => {
      // Root-owned services may already be unregistered on host disposal. Retain the fixture's service for this case so
      // the test exercises the cleanup fallback during root teardown, rather than returning early for an absent service.
      const stoppingContext = kind === 'host' ? ctx.extend({ get: fixture.get, agents: fixture.agents }) : ctx
      try { await stopSubagents(stoppingContext, agent, true); stopped.resolve() }
      catch (error) { stopped.reject(error) }
    })
  } })
  const stopping = expect(stopped.promise).resolves.toBeUndefined()
  try {
    if (kind === 'active') {
      await stopSubagents(pluginContext, agent, true)
      stopped.resolve()
    } else await (kind === 'plugin' ? plugin.dispose() : root.fiber.dispose())
    await stopping
    expect(subagents.drainChildren).toHaveBeenCalledExactlyOnceWith(agent, ['codex-1'])
    expect(agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' }, { keepInbox: true })
    const args: unknown[] = [carrier, 'subagent/end', { id: 'codex-1' }]
    expect(root.events.dispatch('emit', args)).toHaveLength(0)
  } finally { await root.fiber.dispose() }
})
