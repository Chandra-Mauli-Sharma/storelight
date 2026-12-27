import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { CLI_COMMANDS, parseCli } from '../../src/shared/cli'

const query = { command: 'query', connection: 'Shop', database: '', max: 1000, write: false, production: false, values: {} }

it('reads commands and options in any order', () => {
  expect(parseCli([])).toEqual({ command: 'help' })
  expect(parseCli(['query', '-h'])).toEqual({ command: 'help' })
  expect(parseCli(['tables', 'Shop', '-d', 'old'])).toEqual({ command: 'tables', connection: 'Shop', database: 'old' })
  expect(parseCli(['query', 'Shop', 'SELECT 1'])).toEqual({ ...query, sql: 'SELECT 1' })
  expect(parseCli(['query', '--max=5', 'Shop', '--write', '-s', 'Sales', '--set', 'a=x=y', '--set', ':b=']))
    .toEqual({ ...query, max: 5, write: true, saved: 'Sales', values: { a: 'x=y', b: '' } })
  expect(parseCli(['query', 'Shop', '-- all of it\nSELECT 1'])).toMatchObject({ sql: '-- all of it\nSELECT 1' })
  expect(parseCli(['query', 'Shop', '-1'])).toMatchObject({ sql: '-1' })
  expect(parseCli(['query', 'Shop', '--', '--write'])).toMatchObject({ sql: '--write', write: false })
  // Without a query, or with a dash, it comes from the input.
  expect(parseCli(['query', 'Shop', '-'])).toEqual(query)
})

it('takes the format from the name of the file', () => {
  expect(parseCli(['query', 'Shop', 'x', '-o', 'a/b.MD'])).toMatchObject({ output: 'a/b.MD', format: 'markdown' })
  expect(parseCli(['query', 'Shop', 'x', '-o', 'b.md', '--format', 'csv'])).toMatchObject({ format: 'csv' })
  expect(() => parseCli(['query', 'Shop', 'x', '-o', 'b.dat'])).toThrow('--format')
  expect(() => parseCli(['query', 'Shop', 'x', '--format', 'xlsx'])).toThrow('--output')
  expect(() => parseCli(['query', 'Shop', 'x', '--format', 'pdf'])).toThrow('no format pdf')
})

it('says what is wrong', () => {
  expect(() => parseCli(['drop'])).toThrow('no command drop')
  expect(() => parseCli(['query'])).toThrow('Name a connection')
  expect(() => parseCli(['query', 'Shop', 'SELECT', '1'])).toThrow('in quotes')
  expect(() => parseCli(['query', 'Shop', 'x', '--file', 'y'])).toThrow('one query')
  expect(() => parseCli(['query', 'Shop', '--wriet'])).toThrow('no option --wriet')
  expect(() => parseCli(['query', 'Shop', '--file'])).toThrow('needs a value')
  expect(() => parseCli(['query', 'Shop', 'x', '--set', 'a'])).toThrow('name=value')
  expect(() => parseCli(['query', 'Shop', 'x', '--max', '0'])).toThrow('--max')
})

it('is known to the installer', () => {
  expect(readFileSync('npm/storelight.mjs', 'utf8')).toContain(`const COMMANDS = [${CLI_COMMANDS.map((c) => `'${c}'`).join(', ')}]`)
})
