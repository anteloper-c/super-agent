import type { Runtime } from './runtime.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { workerSessionId } from '../executor/dsh.ts'

// Only this installed profile opts in. No network listener or shell command dispatch.
const root = 'D:\\Projects\\Super-agent-Instance\\control'
const active = process.platform === 'win32' && process.env.FLINRO_CONTROL === root
const hold = join(root, 'hold')
const request = join(root, 'request.json')
const status = join(root, 'status.json')
let draining = false
let paused = active && existsSync(hold)
export const intakeHeld = () => active && (draining || paused)

export function localControl(ctx: Context, runtime: Runtime): void {
  if (!active) return
  const { store } = runtime
  let idleSince = 0
  let requestedAt = 0
  let stopping = false
  const started = Date.now()
  function update() {
    if (stopping || runtime.lifetime.aborted) return
    try {
      const now = Date.now()
      if (existsSync(request)) {
        const cmd = JSON.parse(readFileSync(request, 'utf8'))
        if (cmd.pid === process.pid && cmd.started === started && Math.abs(now - cmd.at) < 30000) {
          if (cmd.action === 'pause') {
            writeFileSync(hold, 'manual')
            paused = true
          } else if (cmd.action === 'stop') {
            if (!draining) requestedAt = now
            draining = true
          } else if (cmd.action === 'resume') {
            if (existsSync(hold)) unlinkSync(hold)
            paused = draining = false
          }
        }
        unlinkSync(request)
      }
      const settings = store.settings()
      const github = settings.sources.github
      const health = runtime.health
      const open = store.tickets.open().length
      const busy = store.tickets.active().length
      const running = runtime.executor.activeCount()
      const threads = store.threads.active().length
      const waiting = store.receipts.waiting().length
      const effects = (['assessment','launch','delivery','reply','notice','relay'] as const).some(name => runtime.effects.pending(name))
      const tickets = store.tickets.list()
      const activeAgent = (id: string) => {
        const agent = ctx.agents.get(id as SessionId)
        return agent !== undefined && agent.status !== 'idle'
      }
      const agentBusy = draining && (activeAgent(runtime.masterId) || tickets.some(t => activeAgent(workerSessionId(t.id))))
      const idle = !(open || busy || running || threads || waiting || effects || agentBusy)
      if (!draining || !idle) idleSince = 0
      else if (!idleSince) idleSince = now
      const signal = process.listenerCount('SIGINT') > 0
      const blocked = draining && (!signal || now - requestedAt > 600000)
      if (blocked) {
        writeFileSync(hold, 'needs-review')
        paused = true
        draining = false
        idleSince = 0
      }
      const phase = draining ? 'draining' : paused ? 'hold' : settings.paused || !github?.enabled ? 'disabled'
        : health.runtime?.state !== 'ready' || Object.values(health).some(h => h.state === 'error') ? 'error'
        : health.github?.state === 'ready' ? 'ready' : 'starting'
      const data = { pid: process.pid, started, at: now, phase, github:health.github?.state ?? 'unknown',
        agent:runtime.configured() ? runtime.deployment.github.login : '', model:settings.executor.model?.model ?? '',
        running, open, ended:tickets.length-open, busy, threads, waiting, effects, agentBusy, review:paused && existsSync(hold) && readFileSync(hold,'utf8').trim() === 'needs-review' }
      writeFileSync(status + '.tmp', JSON.stringify(data))
      renameSync(status + '.tmp', status)
      if (draining && idle && idleSince && now - idleSince >= 6000 && signal) {
        stopping = true
        process.emit('SIGINT', 'SIGINT')
      }
    } catch {
      // Never force an exit on incomplete evidence. Stale heartbeats show an error in the tray.
      idleSince = 0
    }
  }
  update()
  const timer = setInterval(update, 2000)
  timer.unref()
  ctx.effect(() => () => clearInterval(timer))
}
