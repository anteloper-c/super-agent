import { excluded, type GithubExclusions } from './github-exclusions.ts'
import type { Trigger } from './core/model.ts'
import type { SettingsVersion } from './app/store.ts'

// The cutover is operator-owned. Never derive it from boot time, a cursor, or a local receipt.
export function utc(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z') ? time : NaN
}
export function after(cutover: string, root: unknown, event: unknown, now = Date.now()): boolean {
  const boundary = utc(cutover), start = utc(root), created = utc(event)
  return boundary < start && start <= created && created <= now
}

type Boundary = { cutoverAt: string; repository: string; githubRules?: GithubExclusions }

// The generation stamp stays immutable. Only a committed release of command intake can
// set a later eligibility boundary. Never infer it from boot time or an event cursor.
export function firstRelease(d: Boundary, revision: number, read: (i: number) => SettingsVersion | undefined): string {
  if (!Number.isSafeInteger(revision) || revision < 1 || !d.repository) return ''
  for (let i = 1; i <= revision; i++) {
    const v = read(i)
    const gh = v?.settings?.sources?.github
    if (!v || v.revision !== i || typeof v.settings.paused !== 'boolean' || typeof gh?.enabled !== 'boolean') return ''
    if (v.settings.paused || !gh.enabled) continue
    if (typeof gh.config?.commandsOnly !== 'boolean' || gh.config.repository !== d.repository
      || !(utc(d.cutoverAt) <= utc(v.savedAt) && utc(v.savedAt) <= Date.now())) return ''
    return v.savedAt
  }
  return ''
}
type Root = { number: number; created_at?: string | undefined; html_url: string }
export function eligible(d: Boundary, item: Root, pull: boolean, expected = item.number): boolean {
  return Number.isSafeInteger(expected) && expected > 0 && item.number === expected
    && !excluded(d, expected)
    && item.html_url.toLowerCase() === ('https://github.com/' + d.repository + (pull ? '/pull/' : '/issues/') + expected).toLowerCase()
    && after(d.cutoverAt, item.created_at, item.created_at)
}

// Only a reader with a matching server-side root can mint a live trigger. A serialized
// or caller-supplied metadata object alone must never qualify for live intake.
const live = new WeakSet<Trigger>()
export function observed(d: Boundary, item: Trigger, root: Root, created: unknown): Trigger {
  if (eligible(d, root, item.meta.isPr === true, Number(item.meta.number)) && after(d.cutoverAt, root.created_at, created)) {
    item.meta.history = { repository: d.repository, root: root.created_at, event: created, url: root.html_url }
    live.add(item)
  }
  return item
}
export function proven(d: Boundary, item: Trigger): boolean {
  const proof = item.meta.history as { repository: string; root: string; event: string; url: string } | undefined
  const n = item.meta.number, pr = item.meta.isPr
  if (!proof || proof.repository !== d.repository || typeof n !== 'number' || typeof pr !== 'boolean'
    || typeof proof.url !== 'string' || !eligible(d, { number: n, created_at: proof.root, html_url: proof.url }, pr)
    || !after(d.cutoverAt, proof.root, proof.event) || !after(d.cutoverAt, proof.event, item.at)) return false
  const thread = 'github:' + n
  return item.source === 'github' && item.threads.length === 1 && item.threads[0]?.source === 'github'
    && item.threads[0].id === String(n) && item.channel?.source === 'github' && item.channel.thread === thread
    && item.channel.address.number === String(n) && item.url?.split('#')[0]?.toLowerCase() === proof.url.toLowerCase()
    && ['issue','pull','conversation','inline','review'].includes(String(item.meta.kind))
}
export function admit(d: Boundary, item: Trigger): boolean {
  return live.delete(item) && proven(d, item)
}
