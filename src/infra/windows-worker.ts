/** Windows-only command resolution. Never pass user arguments through cmd.exe. */
import { realpathSync, statSync } from 'node:fs'
import { lstat, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { SetupError } from '../setup.ts'
import { packagePath } from './paths.ts'

const drivePath = /^[a-z]:[\\/]/i
const windowsDevice = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i
export function windowsCommandName(name: string): string {
  const stem = name.toLowerCase().replace(/\.exe$/, '')
  if (!/^[a-z0-9._-]+$/.test(stem) || stem.endsWith('.') || windowsDevice.test(stem) || /\.(cmd|bat|ps1|com)$/.test(stem)) {
    throw new Error('Expected a Windows command name or .exe name')
  }
  return stem
}

const canonical = (path: string): string => {
  try { return realpathSync.native(path).toLowerCase() } catch { return resolve(path).toLowerCase() }
}
export function windowsPath(path: string, exclude?: string): string {
  const ignored = exclude && canonical(exclude)
  return path.split(';').map(item => item.trim().replace(/^"(.*)"$/, '$1'))
    .filter(dir => drivePath.test(dir) && (!ignored || canonical(dir) !== ignored)).join(';')
}

/** Use the same absolute .exe in the host and in DSH. Bare-name lookup must never start in a ticket's cwd. */
export function windowsExe(name: string, path = process.env.PATH ?? '', exclude?: string): string {
  const absolute = drivePath.test(name)
  if (!absolute) windowsCommandName(name)
  if (/[\r\n\0";]/.test(name) || name.slice(2).includes(':') || /\.(cmd|bat|ps1|com)$/i.test(name)) throw new Error('Expected a local Windows .exe')
  const exe = /\.exe$/i.test(name) ? name : name + '.exe'
  const candidates = absolute ? [exe] : windowsPath(path, exclude).split(';').filter(Boolean).map(dir => join(dir, exe))
  for (const file of candidates) {
    try {
      const target = realpathSync.native(file)
      if (!drivePath.test(target) || !/\.exe$/i.test(target) || (exclude && canonical(dirname(target)) === canonical(exclude))) continue
      if (statSync(target).isFile()) return target
    } catch { /* Continue through the absolute PATH entries. */ }
  }
  throw new Error('Cannot resolve a local Windows executable for ' + name)
}

/** Preserve the existing sh -c prepare contract. Never fall back to Windows' WSL launcher. */
export function gitShell(): string {
  const bin = dirname(windowsExe('git'))
  for (const root of [dirname(bin), dirname(dirname(bin))]) {
    try {
      if (statSync(join(root, 'usr', 'bin', 'msys-2.0.dll')).isFile()
        && statSync(join(root, 'cmd', 'git.exe')).isFile()) return windowsExe(join(root, 'bin', 'sh.exe'))
    } catch { /* Not a Git for Windows shell. */ }
  }
  throw new Error('Cannot find Git for Windows sh.exe beside the selected Git installation')
}

/** DSH merges env case-insensitively on Windows. Do the same for the host's Node execFile calls. */
export function windowsEnvironment(base: NodeJS.ProcessEnv, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const replaced = new Set(Object.keys(overrides).map(k => k.toUpperCase()))
  const env = Object.fromEntries(Object.entries(base).filter(([k]) => !replaced.has(k.toUpperCase())))
  return { ...env, ...overrides }
}

const targetsFile = 'worker-targets.txt'
/** Publish the launcher without executing it. Reject unmanaged files, including existing non-identical binaries. */
export async function windowsShims(dir: string, github: string, feishu: string | undefined, blocked: readonly string[],
  marker: string, own: (file: string, text: string) => Promise<void>): Promise<void> {
  const launcher = await readFile(packagePath('lib', 'worker-shim.exe'))
  const needed = new Set(['gh.exe', 'lark-cli.exe'])
  for (const command of blocked) {
    const name = windowsCommandName(command)
    if (['gh', 'git', 'lark-cli'].includes(name)) throw new Error('Cannot block required worker commands')
    needed.add(name + '.exe')
  }
  const before = new Set<string>()
  for (const name of await readdir(dir)) {
    if (name === targetsFile) continue
    const file = join(dir, name)
    if (!name.endsWith('.exe') || !(await lstat(file)).isFile() || !(await readFile(file)).equals(launcher)) {
      throw new SetupError('foreignFile', { file })
    }
    before.add(name.toLowerCase())
  }
  const targets = [marker, windowsExe(github, '', dir), feishu ? windowsExe(feishu, '', dir) : '']
  if (targets.some(value => /[\r\n]/.test(value))) throw new Error('Invalid Worker CLI path')
  await own(join(dir, targetsFile), targets.join('\n') + '\n')
  for (const name of needed) {
    if (before.has(name)) continue
    const tmp = join(dir, '.' + randomUUID() + '.tmp')
    await writeFile(tmp, launcher, { flag: 'wx' })
    await rename(tmp, join(dir, name))
  }
  for (const name of before) if (!needed.has(name)) await unlink(join(dir, name))
}
