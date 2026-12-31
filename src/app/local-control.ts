import { spawn } from 'node:child_process'
import type { Runtime } from './runtime.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { controlTarget, localOrigin } from './control-target.ts'
import { workerSessionId } from '../executor/dsh.ts'

// Request DSH's authenticated entry in the owner process. The panel never gets
// the URL. It can request only the fixed local page, not an arbitrary target.
type WebEntry = { label: string; url: string; open?: boolean }
export function localWebEntry(ctx: Context): string {
  const origin = localOrigin(target, ctx.webServer.host, ctx.webServer.port)
  const entries: WebEntry[] = []
  // The desktop event is absent from the standalone development types.
  const host = ctx as unknown as {
    emit(owner: unknown, event: 'webserver/entry-url', root: string, target: WebEntry[]): void
  }
  host.emit(ctx.webServer, 'webserver/entry-url', origin, entries)
  const candidates = entries.filter(e => e.open === true && e.label === 'dsh web')
  if (candidates.length !== 1 || !candidates[0]) throw new Error('No unique DSH login entry')
  const url = new URL(candidates[0].url)
  if (url.origin !== origin || url.pathname !== '/' || url.username || url.password || url.hash ||
      url.searchParams.size !== 1 || !Array.from(url.searchParams.values())[0]) throw new Error('Invalid local entry')
  return url.href
}

// Use Windows' default browser. The fixed launcher receives the entry via an
// anonymous pipe, never in its script, arguments, environment or output.
function openLocalWeb(ctx: Context, signal: AbortSignal): Promise<boolean> {
  const entry = localWebEntry(ctx)
  const windows = process.env.SystemRoot
  if (!windows || !/^[a-z]:\\Windows$/i.test(windows)) throw new Error('Windows directory unavailable')
  const program = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = [
    "$ErrorActionPreference='Stop'",
    '$link=[Console]::In.ReadLine()',
    'if(!$link){exit 1}',
    '$info=New-Object System.Diagnostics.ProcessStartInfo',
    '$info.UseShellExecute=$true',
    '$info.FileName=$link',
    '$null=[Diagnostics.Process]::Start($info)',
  ].join(';')
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot','WINDIR','SystemDrive','TEMP','TMP','LOCALAPPDATA','APPDATA','ProgramFiles','ProgramFiles(x86)','ProgramData','USERPROFILE','USERNAME','USERDOMAIN']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return new Promise(resolve => {
    const launcher = spawn(program, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, shell: false, env, cwd: windows, timeout: 15000, signal,
      stdio: ['pipe','ignore','ignore'],
    })
    launcher.once('error', () => resolve(false))
    launcher.once('close', code => resolve(code === 0))
    launcher.stdin.once('error', () => resolve(false))
    launcher.stdin.end(entry + '\n')
  })
}

// Paths and port come from the trusted supervisor, never from a control request.
const target = controlTarget(process.platform, process.env)
const root = target?.directory ?? ''
const active = !!target
const hold = join(root, 'hold')
const request = join(root, 'request.json')
const webFile = join(root, 'web-request.json')
const status = join(root, 'status.json')
let draining = false
let paused = active && existsSync(hold)
export const intakeHeld = () => active && (draining || paused)

export function assertControlHost(ctx: Context, stateDir: string) {
  if (!target?.id) return
  localOrigin(target, ctx.webServer.host, ctx.webServer.port)
  if (resolve(stateDir).toLowerCase() !== resolve(root, '..', 'state').toLowerCase()) {
    throw new Error('Local control and state directories belong to different instances')
  }
}

export function localControl(ctx: Context, runtime: Runtime): void {
  if (!target) return
  const { id: instance, port } = target
  const { store } = runtime
  let idleSince = 0
  let requestedAt = 0
  let stopping = false
  const started = Date.now()
  let webAt = 0
  let webState: 'idle' | 'opening' | 'sent' | 'failed' = 'idle'
  function webRequest(now: number) {
    if (!existsSync(webFile)) return
    const raw = readFileSync(webFile, 'utf8')
    unlinkSync(webFile)
    const req = JSON.parse(raw)
    if ((instance && req.instance !== instance) || req.action !== 'panel' || req.pid !== process.pid || req.started !== started ||
        !Number.isSafeInteger(req.at) || req.at <= webAt || Math.abs(now - req.at) > 15000 ||
        webState === 'opening' || draining) return
    webAt = req.at
    webState = 'opening'
    void Promise.resolve().then(() => openLocalWeb(ctx, runtime.lifetime)).then(ok => {
      webState = ok ? 'sent' : 'failed'
    }, () => { webState = 'failed' })
  }
  function update() {
    if (stopping || runtime.lifetime.aborted) return
    try {
      const now = Date.now()
      if (existsSync(request)) {
        const cmd = JSON.parse(readFileSync(request, 'utf8'))
        if ((!instance || cmd.instance === instance) && cmd.pid === process.pid && cmd.started === started &&
            Number.isSafeInteger(cmd.at) && Math.abs(now - cmd.at) < 30000) {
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
      try { webRequest(now) } catch { /* Web errors must not stop the heartbeat or drain. */ }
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
      // Optional display metadata must never block the heartbeat or shutdown.
      let activeDshSubagents: string[] = []
      try { activeDshSubagents = runtime.sessions.activeSubagentModels() } catch { /* omit unavailable agents */ }
      // Publish the stop intent atomically with the last idle heartbeat, before SIGINT.
      const willStop = draining && idle && idleSince > 0 && now - idleSince >= 6000 && signal
      const stopGeneration = willStop ? process.env.SUPERAGENT_GENERATION : undefined
      const data = { instance, port, pid: process.pid, started, at: now, phase, stopGeneration, webAt, webState, github:health.github?.state ?? 'unknown',
        orchestratorModel: settings.eval.model?.model ?? '', activeDshSubagents,
        agent:runtime.configured() ? runtime.deployment.github.login : '', model:settings.executor.model?.model ?? '',
        running, open, ended:tickets.length-open, busy, threads, waiting, effects, agentBusy, review:paused && existsSync(hold) && readFileSync(hold,'utf8').trim() === 'needs-review' }
      writeFileSync(status + '.tmp', JSON.stringify(data))
      renameSync(status + '.tmp', status)
      if (willStop) {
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
