import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { allowLine, engineOf, marks } from '../../vscode/src/findings'

it('says where an editor underlines, and with what words', () => {
  const text = 'CREATE TABLE a (id int);\n\n  ALTER TABLE orders DROP COLUMN legacy;  \nDELETE FROM orders;\n'
  const found = marks(text)
  expect(found.map((m) => [m.line, m.from, m.to, m.rule, m.level])).toEqual([[2, 2, 40, 'drop-column', 'stop'], [3, 0, 19, 'no-where', 'stop']])
  expect(found[0]!.message).toMatch(/^.+\. .+/)
  expect(marks('CREATE TABLE a (id int);')).toEqual([])
  // Windows line ends do not move anything.
  expect(marks(text.replaceAll('\n', '\r\n')).map((m) => [m.line, m.from, m.to])).toEqual([[2, 2, 40], [3, 0, 19]])
})

it('allows a statement with the comment that the quick fix writes', () => {
  const text = 'BEGIN;\n  DROP TABLE old_orders;\nCOMMIT;'
  const [first] = marks(text)
  expect(first).toMatchObject({ line: 1, rule: 'drop-table' })
  const line = allowLine(text, first!.line, first!.rule)
  expect(line).toBe('  -- storelight: allow drop-table\n')
  const lines = text.split('\n')
  lines.splice(1, 0, line.trimEnd())
  expect(marks(lines.join('\n'))).toEqual([])
})

it('takes the kind of database from the setting, or from the file', () => {
  expect(engineOf('mysql', 'SELECT 1')).toBe('mysql')
  expect(engineOf('auto', 'ALTER TABLE `a` ENGINE=InnoDB')).toBe('mysql')
  expect(engineOf('something', 'CREATE INDEX CONCURRENTLY i ON a (b)')).toBe('postgres')
})

it('has the version of the app, and declares what the code uses', () => {
  const root = join(import.meta.dirname, '../..')
  const extension = JSON.parse(readFileSync(join(root, 'vscode/package.json'), 'utf8'))
  expect(extension.version).toBe(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version)
  const code = readFileSync(join(root, 'vscode/src/extension.ts'), 'utf8')
  for (const { command } of extension.contributes.commands) expect(code).toContain(`'${command}'`)
  for (const key of Object.keys(extension.contributes.configuration.properties)) expect(code).toContain(`'${key.replace('storelight.', '')}'`)
  expect(code).toContain(`'${extension.contributes.mcpServerDefinitionProviders[0].id}'`)
})
