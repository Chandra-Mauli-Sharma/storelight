import { expect, it } from 'vitest'
import { readVariables, splitCommand, toolNames } from '../../src/shared/askTools'

it('splits a command like a shell, and runs nothing in it', () => {
  expect(splitCommand('npx -y "@a/b c"  --x=\'1 2\' $(rm)')).toEqual(['npx', '-y', '@a/b c', '--x=1 2', '$(rm)'])
  expect(splitCommand(String.raw`C:\tools\x.exe "a \"b\"" ''`)).toEqual([String.raw`C:\tools\x.exe`, 'a "b"', ''])
  expect(() => splitCommand('a "b')).toThrow(/not closed/)
})
it('reads variables', () => {
  expect(readVariables('A=1\n\nexport B_2="x=y"\r\nC=')).toEqual({ A: '1', B_2: 'x=y', C: '' })
  expect(() => readVariables('no')).toThrow(/NAME=value/)
})
it('gives every tool a name of its own that AI services take', () => {
  expect(toolNames([{ server: 'My Git hub', tool: 'a.b' }, { server: 'My Git hub', tool: 'a b' }, { server: 'x', tool: 'y'.repeat(90) }])).toEqual(['My_Git_hub__a_b', 'My_Git_hub__a_b_2', `x__${'y'.repeat(57)}`])
})
