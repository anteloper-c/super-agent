/** Host calls that moved between DSH 0.2 and the 0.3 desktop CLI. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'

export async function modelCatalog(ctx: Context): Promise<ModelCatalog> {
  if (typeof ctx.sessionController.modelCatalog === 'function') return ctx.sessionController.modelCatalog()
  const controller = (ctx as unknown as { modelController?: { catalog(): Promise<ModelCatalog> } }).modelController
  if (!controller || typeof controller.catalog !== 'function') throw new Error('DSH model catalog unavailable')
  return controller.catalog()
}

type SessionEvents = Awaited<ReturnType<Context['sessionController']['inspect']>>['events']
type Page = { cursor: number; hasMore: boolean; records: { type: 'event'; event: SessionEvents[number] }[] }
interface History {
  events(request: { address: { kind: 'session'; sessionId: SessionId }; maxMessages: number; beforeSeq?: number; throughSeq?: number }, signal: AbortSignal): Promise<Page>
}

/** Preserve event offsets and the first page's snapshot without activating a dormant session. */
export async function transcriptEvents(ctx: Context, sessionId: SessionId): Promise<SessionEvents> {
  const service = ctx.sessionController
  if (typeof service.inspect === 'function') return (await service.inspect(sessionId)).events
  const api = service as unknown as History
  const signal = AbortSignal.timeout(30000)
  const pages: SessionEvents[number][][] = []
  let before = 0, through = -1
  for (;;) {
    const page = await api.events({ address: { kind: 'session', sessionId }, maxMessages: 200,
      ...(pages.length ? { beforeSeq: before, throughSeq: through } : {}) }, signal)
    if (!pages.length) { through = page.cursor; before = through + 1 }
    if (!Number.isSafeInteger(through) || through < -1 || page.cursor !== through ||
      page.records.some(r => r.type !== 'event' || !r.event)) throw new Error('Invalid DSH history page')
    pages.push(page.records.map(r => r.event))
    before -= page.records.length
    if (before < 0 || (page.hasMore && (!page.records.length || before === 0)) || (!page.hasMore && before !== 0)) {
      throw new Error('Incomplete DSH history page')
    }
    if (!page.hasMore) return pages.reverse().flat()
  }
}
