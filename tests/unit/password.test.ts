import { expect, it } from 'vitest'
import { generatePassword } from '../../src/shared/password'

it('makes passwords that servers with rules accept', () => {
  const all = Array.from({ length: 5000 }, generatePassword)
  expect(new Set(all).size).toBe(5000)
  // Without the check, about one in sixty has no digit.
  for (const p of all) expect(p).toMatch(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)\w{6}(-\w{6}){3}$/)
})
