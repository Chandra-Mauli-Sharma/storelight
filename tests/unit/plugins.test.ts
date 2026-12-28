import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { EXAMPLE, readAnswer, readPlugin, readPlugins, withPlugin, type Plugin } from '../../src/shared/plugins'

const one = (id: string, name = id): Plugin => ({ id, name, description: '', source: 'x', on: true, adds: [{ kind: 'show', name: 'Cards' }] })

it('lets only the script of the page itself start', () => {
  const page = readFileSync('src/renderer/public/plugin.html', 'utf8')
  const hash = createHash('sha256').update(/<script>([\s\S]*)<\/script>/.exec(page)![1]!).digest('base64')
  expect(page).toContain(`default-src 'none'; script-src 'sha256-${hash}' blob:;`)
  expect(page).not.toMatch(/connect-src|unsafe-eval/)
})
it('keeps plugins in order, and leaves out what it cannot read', () => {
  expect(withPlugin(withPlugin([], one('b')), one('a')).map((p) => p.id)).toEqual(['a', 'b'])
  expect(withPlugin([one('a'), one('b')], { ...one('a', 'z'), on: false }).map((p) => [p.name, p.on])).toEqual([['b', true], ['z', false]])
  expect(readPlugins([one('a'), { id: '../x', name: 'x', source: 'x' }, null]).map((p) => p.id)).toEqual(['a'])
  expect(() => readPlugin({ ...one('a'), name: ' ' })).toThrow('name')
  expect(() => readPlugin({ ...one('a'), source: 'x'.repeat(500_001) })).toThrow('500 KB')
  expect(() => withPlugin(Array.from({ length: 50 }, (_, i) => one(`p${i}`)), one('more'))).toThrow('room')
  expect(readPlugin({ ...one('a'), adds: [{ kind: 'toString', name: 'x' }, { kind: 'copyAs', name: ' A\n b ' }] }).adds).toEqual([{ kind: 'copyAs', name: 'A b' }])
})
it('takes nothing from a plugin as it is', () => {
  expect(readAnswer({ text: 'x' })).toEqual({ text: 'x' })
  expect(readAnswer({ error: 'Uncaught SyntaxError: Unexpected token', line: 3 })).toEqual({ error: 'SyntaxError: Unexpected token', line: 3 })
  expect(readAnswer(null)).toHaveProperty('error')
  expect(readAnswer({ text: 4 })).toHaveProperty('error')
  expect(readAnswer({ adds: [{ kind: 'show', name: '' }], about: null })).toEqual({ about: { name: '', description: '' }, adds: [{ kind: 'show', name: 'No name' }] })
})
it('has an example that is JavaScript', () => { expect(() => new Function('storelight', EXAMPLE)).not.toThrow() })
