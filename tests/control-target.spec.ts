import { describe, expect, it } from 'vitest'
import { controlTarget, localOrigin } from '../src/app/control-target.ts'

const config = {
  SUPERAGENT_INSTANCE_ID: 'sample-a',
  SUPERAGENT_WEB_PORT: '13101',
  SUPERAGENT_CONTROL: 'D:\\Sample\\One\\control',
}
describe('desktop instance selection', () => {
  it('uses only the configured loopback origin', () => {
    const target = controlTarget('win32', config)
    expect(target?.id).toBe('sample-a')
    expect(localOrigin(target, '127.0.0.1', 13101)).toBe('http://127.0.0.1:13101')
    expect(() => localOrigin(target, '127.0.0.1', 13102)).toThrow()
    expect(() => localOrigin(target, '0.0.0.0', 13101)).toThrow()
  })
  it('keeps unconfigured and Linux instances independent', () => {
    expect(controlTarget('linux', config)).toBeUndefined()
    expect(controlTarget('win32', {})).toBeUndefined()
  })
  it('rejects ambiguous instance bindings', () => {
    for (const override of [
      { SUPERAGENT_WEB_PORT: '65536' }, { SUPERAGENT_INSTANCE_ID: '' },
      { SUPERAGENT_CONTROL: '..\\control' }, { SUPERAGENT_CONTROL: 'D:\\A\\..\\control' },
      { SUPERAGENT_CONTROL: '\\\\server\\share\\control' }, { FLINRO_CONTROL: 'other' },
    ]) expect(() => controlTarget('win32', { ...config, ...override })).toThrow()
  })
})
