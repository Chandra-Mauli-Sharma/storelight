import { describe, expect, it } from 'vitest'
import { accelerator, commandFor, COMMANDS, defaultKeys, keysOf, keysProblem, parseKeys, pressed } from '../../src/shared/keys'

const press = (key: string, code: string, held = ''): Parameters<typeof pressed>[0] => ({ key, code, metaKey: held.includes('m'), ctrlKey: held.includes('c'), altKey: held.includes('a'), shiftKey: held.includes('s') })

describe('keyboard shortcuts', () => {
  it('reads the keys that are pressed', () => {
    expect(pressed(press('k', 'KeyK', 'c'), false)).toBe('Mod K')
    expect(pressed(press('K', 'KeyK', 'ms'), true)).toBe('Mod Shift K')
    expect(pressed(press('?', 'Slash', 'cs'), false)).toBe('Mod Shift /')
    expect(pressed(press('Tab', 'Tab', 'c'), true)).toBe('Ctrl Tab')
    expect(pressed(press('Tab', 'Tab', 'c'), false)).toBe('Mod Tab')
    expect(pressed(press('Control', 'ControlLeft', 'c'), false)).toBeNull()
    // The letter on the key counts, on a French keyboard too. Option and Cyrillic change it.
    expect(pressed(press('a', 'KeyQ', 'c'), false)).toBe('Mod A')
    expect(pressed(press('˚', 'KeyK', 'ma'), true)).toBe('Mod Alt K')
    expect(pressed(press('л', 'KeyK', 'c'), false)).toBe('Mod K')
    expect(pressed(press('F5', 'F5'), false)).toBe('F5')
  })

  it('refuses keys that are needed for something else', () => {
    for (const mac of [true, false]) {
      for (const keys of ['K', 'Shift K', 'Alt K', 'Mod C', 'Mod 3', 'Mod Up', 'Mod Q']) expect(keysProblem(keys, mac), keys).not.toBeNull()
      for (const keys of ['F5', 'Shift F5', 'Mod J', 'Mod Alt K', 'Mod Shift Enter', 'Mod ;']) expect(keysProblem(keys, mac), keys).toBeNull()
    }
    expect(keysProblem('Mod H', true)).toMatch(/system/)
    expect(keysProblem('Ctrl J', true)).toBeNull()
    expect(keysProblem('Ctrl J', false)).not.toBeNull()
  })

  it('gives every command its own keys, which can be used', () => {
    for (const mac of [true, false]) {
      const all = COMMANDS.map((c) => defaultKeys(c, mac)).filter(Boolean)
      expect(new Set(all).size).toBe(all.length)
      for (const keys of all) expect(keysProblem(keys, mac), keys).toBeNull()
    }
    expect(accelerator('Mod Shift T')).toBe('CmdOrCtrl+Shift+T')
  })

  it('keeps what was chosen, and nothing that cannot work', () => {
    const keys = parseKeys({ run: 'F5', explain: '', format: 'Mod C', 'new-query': 'Mod T', nothing: 'F6', cancel: 7 }, false)
    expect(keys).toEqual({ run: 'F5', explain: '' })
    expect(parseKeys('x', false)).toEqual({})
    expect(keysOf('run', keys, false)).toBe('F5')
    expect(commandFor('Mod Enter', keys, false)).toBeUndefined()
    expect(commandFor('F5', keys, false)).toBe('run')
  })
})
