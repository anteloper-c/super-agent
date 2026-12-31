import { writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { defaults } from '../../src/github-rules.ts'
import { record } from '../../src/kv.ts'
import type { Store } from '../../src/app/store.ts'

/** Seed the two version markers for synthetic stores that simulate a later boot. */
export function markTestStore(directory: string, store: Store) {
  const boundary = JSON.stringify([directory, defaults])
  writeFileSync(join(directory, '.source-state-v2'), boundary, { flag: 'wx' })
  store.set(record<string>('source-state-v2'), boundary)
}

export const fakeCli = (directory: string, name: string) => join(directory, process.platform === 'win32' ? name + '.exe' : name)

/** Match the logical tool name after production has resolved the Windows executable. */
export function normalizeTestCommand(argv: string[]) {
  if (process.platform !== 'win32' || !argv[0]) return
  const file = basename(argv[0]).toLowerCase()
  if (file === 'git.exe' || file === 'sh.exe') argv[0] = file.slice(0, -4)
}

export const isPrepareShell = (file: string | undefined) => !!file && (process.platform === 'win32'
  ? /[\\/]bin[\\/]sh\.exe$/i.test(file) : file === 'sh')
