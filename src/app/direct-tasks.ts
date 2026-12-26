/** An authenticated local client dispatches explicit work and polls its ticket, with no outbound channel. */
import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { key, latestAssignment, threadKey, type Engine, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, DirectPolicySchema } from '../policy.ts'
import type { SourceKind } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { preview, ticketCard } from './cards.ts'
import type { Store } from './store.ts'

const actor = { source: 'direct', id: 'local' }
const directKind: SourceKind = {
  kind: actor.source,
  title: { zh: '本机派单', en: 'Local tasks' },
  description: { zh: '本机客户端通过认证后提交任务并查询结果。', en: 'Authenticated local clients submit tasks and poll results.' },
  schema: z.object({}).strict(), fields: [], health: [],
  policy: {
    schema: DirectPolicySchema,
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '允许的本机身份', en: 'Allowed local identity' },
      columns: [{ key: 'id', type: 'text', label: { zh: '身份', en: 'Identity' }, pattern: actor.id }] }],
    explicit: { zh: '添加 local 即允许持有令牌的客户端直接派单。', en: 'Add local to allow the token holder to dispatch explicit tasks.' },
  },
}

const submission = z.object({
  requestId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  text: z.string().max(32_000).refine(text => !!text.trim() && !text.includes('\0')),
}).strict()

/** Only these fixed messages may cross the direct API boundary. */
export class DirectError extends Error {
  constructor(readonly status: number, code: string) { super(code) }
}

interface DirectHost {
  store: Store
  sources: SourceRegistry
  engine: Pick<Engine, 'receive' | 'decide'>
  configured(): boolean
  lifetime: AbortSignal
}

/** Admission ceilings per state database. No history is evicted to make room for a new ID. */
const limits = { reading: 8, pending: 16, open: 64, retained: 4096, bytes: 16 * 1024 * 1024 }

function snapshot(ticket: Ticket, paused: boolean) {
  const assignment = latestAssignment(ticket)
  if (!assignment) throw new DirectError(500, 'incomplete_task')
  // A legacy retry may have retained an older question before the new assignment reported anything.
  const { report } = assignment
  const { state, pr_number } = ticketCard(report ? ticket : { ...ticket, attention: undefined })
  // Failed and waiting reports can contain raw executor errors, subprocess output or an earlier report.
  const summary = report && ['ready', 'progress', 'blocked', 'dropped'].includes(report.state) ? report.summary : null
  const end = ticket.ended
  return { taskId: ticket.id, createdAt: ticket.createdAt, updatedAt: ticket.updatedAt, paused, state,
    assignment: { id: assignment.id, state: assignment.state }, report: report ? { state: report.state, at: report.at, summary } : null,
    question: report ? ticket.attention?.question ?? null : null, prNumber: pr_number ?? null,
    ended: end ? { at: end.at, outcome: end.outcome, by: end.by } : null }
}

/** Mount the Source only when the operator provides a SHA-256 verifier. No plaintext token in the host configuration. */
export function directTasks(host: DirectHost, verifier: string | undefined) {
  if (!verifier || !/^[a-f0-9]{64}$/i.test(verifier)) return undefined
  const expected = Buffer.from(verifier, 'hex')
  const { store, sources, engine } = host
  sources.register(directKind)
  let reading = 0

  function authorize() {
    if (host.lifetime.aborted) throw new DirectError(503, 'stopping')
    const settings = store.settings()
    if (!sources.instance(actor.source, settings)?.enabled || !allowedSender(settings, actor)) throw new DirectError(403, 'forbidden')
    return settings.paused
  }

  function lookup(id: string) {
    const ticket = /^[0-9a-f]{32}$/.test(id) ? store.tickets.get(id) : undefined
    if (!ticket || ticket.mandate.actor.source !== actor.source || ticket.mandate.actor.id !== actor.id
      || store.triggers.get(ticket.origin.triggerId)?.source !== actor.source) throw new DirectError(404, 'task_not_found')
    return ticket
  }

  return {
    authenticated(header: string | undefined) {
      const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(header ?? '')?.[1]
      return !!token && timingSafeEqual(expected, createHash('sha256').update(token).digest())
    },
    get(id: string) {
      const paused = authorize()
      return snapshot(lookup(id), paused)
    },
    async submit(read: () => Promise<unknown>) {
      if (reading >= limits.reading) throw new DirectError(429, 'busy')
      reading++
      let body: unknown
      try { body = await read() } finally { reading-- }
      const paused = authorize()
      const input = submission.safeParse(body)
      if (!input.success) throw new DirectError(400, 'invalid_task')
      const { requestId, text } = input.data
      const id = key('direct-task', actor.id, requestId)
      const thread = { source: actor.source, id }
      return store.atomic(() => {
        const existing = store.triggers.get(id)
        if (existing) {
          if (existing.source !== actor.source || existing.text !== text) throw new DirectError(409, 'request_conflict')
          // Re-evaluation can replace the disposition. The original accept remains indexed on this private thread.
          const accepted = store.decisions.byThread(threadKey(thread)).find(item => item.kind === 'accept' && item.triggerIds.includes(id))
          if (!accepted?.ticketId) throw new DirectError(500, 'incomplete_task')
          return { ...snapshot(lookup(accepted.ticketId), paused), reused: true }
        }
        if (!host.configured()) throw new DirectError(503, 'setup_pending')
        if (store.threads.get(threadKey(thread))) throw new DirectError(409, 'request_conflict')
        const trigger: Trigger = { id, source: actor.source, actor, threads: [thread], text, at: new Date().toISOString(),
          addressed: 'direct', human: true, meta: {} }
        const usage = store.read.directUsage()
        if (usage.retained >= limits.retained || usage.bytes + Buffer.byteLength(JSON.stringify(trigger)) > limits.bytes) {
          throw new DirectError(429, 'retention_limit')
        }
        if (usage.open >= limits.open || usage.pending >= limits.pending) throw new DirectError(429, 'queue_full')
        const received = engine.receive(trigger)
        if (received !== 'stored') throw new DirectError(403, 'not_admitted')
        // Use the Engine's gate-only Eval for an explicit dispatch. Its launch effect commits with the Trigger and Ticket.
        const title = preview(text.trim())
        const decision = engine.decide(id, { kind: 'accept', title, scope: title, name: 'direct-task',
          reason: { code: 'explicitRouted' },
          note: 'This request has no reply channel. Skip acknowledgement. Return the result or question via orchestrator_report without question_for_trigger_id.' })
        if (decision.kind !== 'accept' || decision.strength !== 'explicit' || !decision.ticketId) throw new DirectError(403, 'not_admitted')
        return { ...snapshot(lookup(decision.ticketId), paused), reused: false }
      })
    },
  }
}
export type DirectTasks = NonNullable<ReturnType<typeof directTasks>>
