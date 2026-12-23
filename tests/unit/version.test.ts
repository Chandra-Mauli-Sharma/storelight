import { expect, it } from 'vitest'
import { isNewer } from '../../src/shared/version'

it('compares versions as numbers', () => {
  expect(isNewer('1.25.0', '1.24.9')).toBe(true)
  expect(isNewer('1.100.0', '1.99.0')).toBe(true)
  expect(isNewer('2.0.0', '1.99.99')).toBe(true)
  for (const [a, b] of [['1.24.0', '1.24.0'], ['1.9.0', '1.24.0'], ['1.24.0', '1.24.1'], ['1.26.0-beta', '1.25.0'], ['x', '1.0.0'], ['', '1.0.0']]) expect(isNewer(a!, b!), a).toBe(false)
})
