import { normalizeExclusions, type GithubExclusions } from './github-exclusions.ts'

/** Immutable profile-level GitHub entry rules, shared by every reader and by recovery. */
export interface GithubRules extends GithubExclusions {
  readonly commands: readonly string[]
  readonly mentions: boolean
}
export const DEFAULT_COMMAND = '/yuer07'
export const defaults: GithubRules = { commands: [DEFAULT_COMMAND], mentions: false, exclusions: [] }

export function githubRules(commands: readonly string[], mentions: boolean, exclusions: readonly string[]): GithubRules {
  if (commands.some(c => !/^\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(c))) throw new Error('Invalid GitHub command')
  if (!commands.length && !mentions) throw new Error('Choose at least one explicit GitHub trigger')
  return { commands: [...new Set(commands)].sort(), mentions, exclusions: normalizeExclusions(exclusions) }
}

export function explicitKind(body: string | null | undefined, agent: string, rules = defaults): 'command' | 'mention' | undefined {
  if (!body || /<!--\s*dsh-superagent\s*:/i.test(body)) return
  const token = /^([^ \t\r\n]+)(?:[ \t]|\r?\n)\s*\S/.exec(body)?.[1]
  if (!token) return
  if (rules.commands.includes(token)) return 'command'
  if (agent && rules.mentions && token.toLowerCase() === '@' + agent.toLowerCase()) return 'mention'
}
