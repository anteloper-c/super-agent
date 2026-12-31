import { win32 } from 'node:path'

export interface ControlTarget { id: string; directory: string; port: number }

/** The launcher supplies all three values together, or no local control at all. */
export function controlTarget(platform: string, env: NodeJS.ProcessEnv): ControlTarget | undefined {
  if (platform !== 'win32') return
  const { SUPERAGENT_INSTANCE_ID: id, SUPERAGENT_CONTROL: directory, SUPERAGENT_WEB_PORT: port } = env
  if (id === undefined && directory === undefined && port === undefined) {
    // Existing supervisor, with exactly its original opt-in and trust boundary.
    const legacy = 'D:\\Projects\\Super-agent-Instance\\control'
    if (env.FLINRO_CONTROL === legacy) return { id: '', directory: legacy, port: 13080 }
    return
  }
  if (env.FLINRO_CONTROL !== undefined || !id || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) ||
      !directory || !/^[a-z]:\\[^\\]+\\.+/i.test(directory) || win32.basename(directory) !== 'control' ||
      win32.normalize(directory) !== directory || /[. ]\\|[<>:"/|?*\x00-\x1f]/.test(directory.slice(2)) ||
      !port || !/^[1-9]\d{3,4}$/.test(port) || +port < 1024 || +port > 65535) {
    throw new Error('Invalid or conflicting local instance settings')
  }
  return { id, directory, port: +port }
}

export function localOrigin(target: ControlTarget | undefined, host: string | undefined, port: number | undefined) {
  if (!target || host !== '127.0.0.1' || port !== target.port) throw new Error('Unexpected local host')
  return 'http://127.0.0.1:' + port
}
