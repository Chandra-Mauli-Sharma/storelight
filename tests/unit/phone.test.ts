import { expect, it } from 'vitest'
import { isNear, lock, newKey, unlock } from '../../src/shared/phone'

it('locks a message so that only the same key opens it', () => {
  const key = newKey()
  const box = lock({ ask: 'पुणे', rows: [1, null] }, key)
  expect(unlock(box, key)).toEqual({ ask: 'पुणे', rows: [1, null] })
  expect(Buffer.from(box).toString('latin1')).not.toContain('ask')
  expect(lock({ a: 1 }, key)).not.toEqual(lock({ a: 1 }, key))
  const changed = box.slice()
  changed[changed.length - 1]! ^= 1
  for (const [b, k] of [[box, newKey()], [changed, key], [new Uint8Array(3), key]] as const) expect(unlock(b, k)).toBeNull()
})

it('knows which addresses are on the local network', () => {
  for (const a of ['127.0.0.1', '10.0.0.4', '192.168.1.7', '172.16.0.1', '172.31.255.1', '::ffff:192.168.1.7']) expect(isNear(a), a).toBe(true)
  for (const a of [undefined, '', '8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.1.1', '110.0.0.1', '::ffff:8.8.8.8', '2001:db8::1']) expect(isNear(a), String(a)).toBe(false)
})
