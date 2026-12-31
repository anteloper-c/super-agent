/** An authenticated local client dispatches explicit work and polls its ticket, with no outbound channel. */
import { KV } from '../kv.ts'
import { intakeHeld } from './local-control.ts'
import { action, clientRegistry, legacySubmission, message, sha256, submission, type Client, type Permission } from './task-clients.ts'
import { z } from 'zod'
import { canRetry, key, latestAssignment, threadKey, type Engine, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, DirectPolicySchema } from '../policy.ts'
import type { SourceKind } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { preview, ticketCard } from './cards.ts'
import type { Store } from './store.ts'

const directKind: SourceKind = {
  kind: 'direct',
  title: { zh: '本机派单', en: 'Local tasks' },
  description: { zh: '本机客户端通过认证后提交任务并查询结果。', en: 'Authenticated local clients submit tasks and poll results.' },
  schema: z.object({}).strict(), fields: [], health: [],
  policy: {
    schema: DirectPolicySchema,
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '允许的本机身份', en: 'Allowed local identity' },
      columns: [{ key: 'id', type: 'text', label: { zh: '身份', en: 'Identity' }, pattern: 'local|client-[a-z0-9][a-z0-9_-]{0,47}' }] }],
    explicit: { zh: '填入客户端身份并在宿主配置对应权限。local 仅用于旧接口。', en: 'List the configured client ID. The local identity is for the legacy API only.' },
  },
}

/** Only these fixed messages may cross the direct API boundary. */
export class DirectError extends Error {
  constructor(readonly status: number, code: string) { super(code) }
}

interface DirectHost {
  store: Store
  sources: SourceRegistry
  engine: Pick<Engine, 'decide' | 'directMessage' | 'retryTicket' | 'stopTicket'>
  receiveDirect: (trigger: Trigger) => ReturnType<Engine['receive']>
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

/** Project public lifecycle milestones without serializing inputs, diagnostics or private thread IDs. */
function events(ticket: Ticket) {
  const items: { at: string; type: string; assignmentId?: string; state?: string }[] = [{ at: ticket.createdAt, type: 'created' }]
  for (const a of ticket.assignments) {
    items.push({ at: a.createdAt, type: 'queued', assignmentId: a.id })
    if (a.startedAt) items.push({ at: a.startedAt, type: 'started', assignmentId: a.id })
    if (a.report) items.push({ at: a.report.at, type: 'report', assignmentId: a.id, state: a.report.state })
    if (a.endedAt) items.push({ at: a.endedAt, type: 'assignment_ended', assignmentId: a.id })
  }
  for (const input of ticket.inputs) if (input.kind === 'text' && input.directSender) items.push({ at: input.at, type: 'message' })
  if (ticket.ended) items.push({ at: ticket.ended.at, type: 'ended', state: ticket.ended.outcome })
  return items.sort((a, b) => a.at.localeCompare(b.at))
}

function requirePermission(client: Client, permission: Permission) {
  if (!client.permissions.includes(permission)) throw new DirectError(403, 'forbidden')
}

function parseTask(client: Client, body: unknown) {
  if (client.id === 'local') {
    const result = legacySubmission.safeParse(body)
    if (!result.success) throw new DirectError(400, 'invalid_task')
    return { ...result.data, title: undefined, meta: {}, model: undefined }
  }
  const result = submission.safeParse(body)
  if (!result.success) throw new DirectError(400, 'invalid_task')
  const { requestId, title, instruction, context, metadata, execution } = result.data
  const model = client.models.find(m => m.alias === execution.model)?.route
  if (execution.model !== 'default' && !model) throw new DirectError(403, 'model_not_allowed')
  const text = [instruction, ...context.map(c => 'Context:\n' + c.content)].join('\n\n')
  if (text.length > 32000) throw new DirectError(400, 'invalid_task')
  const fingerprint = sha256(JSON.stringify([title, instruction, context, Object.entries(metadata).sort(([a], [b]) => a < b ? -1 : 1), execution]))
  return { requestId, title, text, model, meta: { fingerprint, metadata, model: execution.model } }
}

export function directTasks(host: DirectHost, verifier: string | undefined, config?: string) {
  const clients = clientRegistry(verifier, config)
  if (!clients) return
  const { store, sources, engine } = host
  sources.register(directKind)
  let reading = 0
  async function readBody(read: () => Promise<unknown>) {
    if (reading >= limits.reading) throw new DirectError(429, 'busy')
    reading++
    try { return await read() } finally { reading-- }
  }

  function session(header: string | undefined, legacy: boolean) {
    const identified = clients!.identify(header, legacy)
    if (!identified) throw new DirectError(401, 'unauthorized')
    const client = identified
    const actor = { source: 'direct', id: client.id }
    function authorize(permission: Permission) {
      if (host.lifetime.aborted) throw new DirectError(503, 'stopping')
      const settings = store.settings()
      if (!sources.instance(actor.source, settings)?.enabled || !allowedSender(settings, actor)) throw new DirectError(403, 'forbidden')
      requirePermission(client, permission)
      return settings.paused
    }
    function visible(ticket: Ticket, any: boolean) {
      const owner = ticket.mandate.actor
      if (owner.source !== 'direct' || (!any && owner.id !== actor.id)) return false
      const root = store.triggers.get(ticket.origin.triggerId)
      return root?.source === 'direct' && root.actor.source === 'direct' && root.actor.id === owner.id
    }
    function lookup(id: string, any = false) {
      const ticket = /^[0-9a-f]{32}$/.test(id) ? store.tickets.get(id) : undefined
      if (!ticket || !visible(ticket, any)) throw new DirectError(404, 'task_not_found')
      return ticket
    }
    function openForWork() {
      if (intakeHeld()) throw new DirectError(409, 'intake_held')
      if (!host.configured()) throw new DirectError(503, 'setup_pending')
    }
    function view(ticket: Ticket, paused: boolean) {
      const base = snapshot(ticket, paused)
      if (legacy) return base
      const root = store.triggers.get(ticket.origin.triggerId)!
      return { ...base, title: ticket.title, metadata: root.meta.metadata ?? {}, model: root.meta.model ?? 'default' }
    }
    authorize('read')
    return {
      capabilities() {
        const paused = authorize('read')
        return { version: 1, clientId: actor.id, permissions: client.permissions, paused, intakeHeld: intakeHeld(),
          configured: host.configured(), models: ['default', ...client.models.map(m => m.alias)] }
      },
      list(offset: number, limit: number) {
        const paused = authorize('read')
        const any = client.permissions.includes('read:any')
        const rows = store.read.directPage(any ? undefined : actor.id, offset, limit + 1)
        return { tasks: rows.slice(0, limit).filter(t => visible(t, any)).map(t => view(t, paused)),
          nextOffset: rows.length > limit ? offset + limit : null }
      },
      get(id: string, section?: string) {
        const paused = authorize('read')
        const ticket = lookup(id, client.permissions.includes('read:any'))
        if (section === 'events') return { taskId: id, events: events(ticket) }
        if (section === 'result') {
          const { taskId, state, assignment, report, question, prNumber, ended } = snapshot(ticket, paused)
          return { taskId, state, assignment, report, question, prNumber, ended }
        }
        return view(ticket, paused)
      },
      async submit(read: () => Promise<unknown>) {
        const body = await readBody(read)
        const paused = authorize('create')
        const { requestId, text, title, meta, model } = parseTask(client, body)
        const id = key('direct-task', actor.id, requestId)
        const thread = { source: actor.source, id }
        return store.atomic(() => {
          const existing = store.triggers.get(id)
          if (existing) {
            if (existing.source !== actor.source || existing.actor.id !== actor.id || existing.text !== text
              || ('fingerprint' in meta && existing.meta.fingerprint !== meta.fingerprint)) throw new DirectError(409, 'request_conflict')
            const accepted = store.decisions.byThread(threadKey(thread)).find(item => item.kind === 'accept' && item.triggerIds.includes(id))
            if (!accepted?.ticketId) throw new DirectError(500, 'incomplete_task')
            return { ...view(lookup(accepted.ticketId), paused), reused: true }
          }
          openForWork()
          if (store.threads.get(threadKey(thread))) throw new DirectError(409, 'request_conflict')
          const trigger: Trigger = { id, source: actor.source, actor, threads: [thread], text, at: new Date().toISOString(),
            addressed: 'direct', human: true, meta }
          const usage = store.read.directUsage()
          if (usage.retained >= limits.retained || usage.bytes + Buffer.byteLength(JSON.stringify(trigger)) > limits.bytes) {
            throw new DirectError(429, 'retention_limit')
          }
          if (usage.open >= limits.open || usage.pending >= limits.pending) throw new DirectError(429, 'queue_full')
          const result = host.receiveDirect(trigger)
          if (result !== 'stored') throw new DirectError(403, 'not_admitted')
          const label = title ?? preview(text.trim())
          const decision = engine.decide(id, { kind: 'accept', title: label, scope: label, name: 'direct-task',
            reason: { code: 'explicitRouted' },
            note: 'This request has no reply channel. Skip acknowledgement. Return the result or question via orchestrator_report without question_for_trigger_id.' })
          if (decision.kind !== 'accept' || decision.strength !== 'explicit' || !decision.ticketId) throw new DirectError(403, 'not_admitted')
          if (model) store.set(KV.taskModel(decision.ticketId), model)
          return { ...view(lookup(decision.ticketId), paused), reused: false }
        })
      },
      async update(id: string, op: 'messages' | 'stop' | 'retry', read: () => Promise<unknown>) {
        const body = await readBody(read)
        const any = op === 'stop' && client.permissions.includes('stop:any')
        const paused = authorize(any ? 'stop:any' : op === 'messages' ? 'message' : op)
        const input = (op === 'messages' ? message : action).safeParse(body)
        if (!input.success) throw new DirectError(400, 'invalid_action')
        const actionId = key('task-action', actor.id, input.data.requestId)
        const record = KV.taskAction(actionId)
        const text = 'text' in input.data ? String(input.data.text) : ''
        const fingerprint = sha256(JSON.stringify([id, op, text]))
        return store.atomic(() => {
          const ticket = lookup(id, any)
          const existing = store.get(record)
          if (existing) {
            if (existing !== fingerprint) throw new DirectError(409, 'request_conflict')
            return { ...view(ticket, paused), reused: true }
          }
          if (ticket.ended) throw new DirectError(409, 'task_ended')
          if (op !== 'stop') openForWork()
          if (op === 'stop') engine.stopTicket(id)
          else if (op === 'retry') {
            if (!canRetry(ticket)) throw new DirectError(409, 'not_retryable')
            engine.retryTicket(id)
          } else {
            if (ticket.inputs.filter(item => item.kind === 'text' && item.directSender).length >= 128) {
              throw new DirectError(429, 'message_limit')
            }
            engine.directMessage(id, actor.id, actionId, text)
          }
          store.set(record, fingerprint)
          return { ...view(lookup(id, any), paused), reused: false }
        })
      },
    }
  }
  return { session, v1: clients.v1, legacy: clients.legacy }
}
export type DirectTasks = NonNullable<ReturnType<typeof directTasks>>
