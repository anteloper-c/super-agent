/** Native client credentials and request validation. Never put raw verifiers in capabilities or errors. */
import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { ClientId, RoleModelSchema } from '../policy.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/i)
const alias = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/)
const permission = z.enum(['read', 'create', 'message', 'stop', 'retry', 'read:any', 'stop:any'])
export type Permission = z.infer<typeof permission>
const client = z.strictObject({
  id: ClientId, sha256: digest,
  permissions: z.array(permission).min(1).max(7).refine(items => items.includes('read')
    && new Set(items).size === items.length && (!items.includes('stop:any') || items.includes('read:any'))),
  models: z.array(z.strictObject({ alias: alias.refine(name => name !== 'default'), route: RoleModelSchema })).max(32)
    .refine(items => new Set(items.map(item => item.alias)).size === items.length).default([]),
})
export type Client = Omit<z.infer<typeof client>, 'sha256'>
export function sha256(text: string) { return createHash('sha256').update(text).digest('hex') }

export function clientRegistry(legacy: string | undefined, config: string | undefined) {
  const entries: { identity: Client; expected: Buffer }[] = []
  if (legacy && digest.safeParse(legacy).success) entries.push({
    identity: { id: 'local', permissions: ['create', 'read'], models: [] }, expected: Buffer.from(legacy, 'hex'),
  })
  if (config !== undefined) {
    try {
      const clients = z.array(client).max(64).parse(JSON.parse(config))
      for (const { sha256, ...identity } of clients) {
        const expected = Buffer.from(sha256, 'hex')
        if (entries.some(e => e.identity.id === identity.id || e.expected.equals(expected))) return
        entries.push({ identity, expected })
      }
    } catch { return }
  }
  if (!entries.length) return
  return {
    v1: entries.some(e => e.identity.id !== 'local'),
    legacy: entries.some(e => e.identity.id === 'local'),
    identify(header: string | undefined, legacy: boolean): Client | undefined {
      const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(header ?? '')?.[1]
      if (!token) return
      const hash = createHash('sha256').update(token).digest()
      let found: Client | undefined
      for (const entry of entries) {
        if (timingSafeEqual(hash, entry.expected) && (entry.identity.id === 'local') === legacy) found = entry.identity
      }
      return found
    },
  }
}

const requestId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const nonempty = (max: number) => z.string().max(max).refine(s => !!s.trim() && !s.includes('\0'))
export const legacySubmission = z.strictObject({ requestId, text: nonempty(32000) })
export const submission = z.strictObject({
  requestId, title: nonempty(200).optional(), instruction: nonempty(32000),
  context: z.array(z.strictObject({ type: z.literal('text'), content: nonempty(16000) })).max(16).default([]),
  execution: z.strictObject({ model: alias }).default({ model: 'default' }),
  metadata: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/), z.string().max(512))
    .refine(data => Object.keys(data).length <= 32).default({}),
})
export const action = z.strictObject({ requestId })
export const message = z.strictObject({ requestId, text: nonempty(8000) })
