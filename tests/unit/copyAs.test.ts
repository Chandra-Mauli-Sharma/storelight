import { expect, it } from 'vitest'
import type { Block } from '../../src/shared/copy'
import { canCopyAs, COPY_AS, COPY_GROUPS, COPY_OPTIONS, writeAs, type CopyAs, type CopyOptions } from '../../src/shared/copyAs'
import type { Engine, ResultColumn } from '../../src/shared/types'

const id: ResultColumn = { name: 'id', type: 'int', kind: 'number' }
const name: ResultColumn = { name: 'full name', type: 'varchar', kind: 'text' }
const data: ResultColumn = { name: 'data', type: 'json', kind: 'json' }
const block: Block = { columns: [id, name, data], rows: [['1', "O'Hara \\ \"x\"", '{"a": true, "b": "null"}'], ['20', null, null]] }
const place = { engine: 'postgres' as Engine, table: { schema: 'public', name: 'people' }, keys: [{ column: id, cells: ['1', '20'] }] }
const as = (format: CopyAs, options: Partial<CopyOptions> = {}, b = block, engine: Engine = 'postgres'): string => writeAs(b, format, { ...COPY_OPTIONS, ...options }, { ...place, engine })

it('offers every format in one group', () => {
  expect(COPY_GROUPS.flatMap(([, all]) => all).toSorted()).toEqual(Object.keys(COPY_AS).toSorted())
})

it('writes tables', () => {
  const two: Block = { columns: [id, name], rows: [['1', 'a;b'], ['20', null], ['3', '東京']] }
  expect(as('csv', { separator: ';', nulls: 'NULL' }, two)).toBe('id;full name\n1;"a;b"\n20;NULL\n3;東京')
  expect(as('tsv', { names: false }, two)).toBe('1\ta;b\n20\t\n3\t東京')
  expect(as('text', { nulls: '-' }, two)).toBe('id | full name\n---+----------\n 1 | a;b\n20 | -\n 3 | 東京')
  expect(as('lines', {}, two)).toBe('id: 1\nfull name: a;b\n\nid: 20\nfull name: \n\nid: 3\nfull name: 東京')
  expect(as('html', {}, { columns: [name], rows: [['<x>']] })).toContain('<td>&lt;x&gt;</td>')
})

it('writes data', () => {
  expect(JSON.parse(as('lists'))).toEqual([['id', 'full name', 'data'], [1, "O'Hara \\ \"x\"", { a: true, b: 'null' }], [20, null, null]])
  expect(as('yaml')).toBe('- id: 1\n  full name: "O\'Hara \\\\ \\"x\\""\n  data: {"a": true, "b": "null"}\n- id: 20\n  full name: null\n  data: null')
  const words: Block = { columns: [name], rows: ['no', 'Asha Rao', '007', '', ' x', 'a: b', '2026-01-02', '-'].map((v) => [v]) }
  expect(as('yaml', {}, words).split('\n').map((l) => l.replace('- full name: ', ''))).toEqual(['"no"', 'Asha Rao', '"007"', '""', '" x"', '"a: b"', '"2026-01-02"', '"-"'])
})

it('writes code', () => {
  expect(as('python')).toBe('[\n  {"id": 1, "full name": "O\'Hara \\\\ \\"x\\"", "data": {"a": True, "b": "null"}},\n  {"id": 20, "full name": None, "data": None},\n]')
  expect(as('javascript')).toContain('{ id: 1, "full name": ')
  expect(as('php')).toContain(`['id' => 1, 'full name' => 'O\\'Hara \\\\ "x"', 'data' => '{"a": true, "b": "null"}']`)
  expect(as('php')).toContain("['id' => 20, 'full name' => null, 'data' => null]")
})

it('writes SQL', () => {
  const two: Block = { columns: [id, name], rows: [['1', 'a'], ['20', null]] }
  expect(as('select', {}, two, 'mysql')).toBe("SELECT 1 AS `id`, 'a' AS `full name` UNION ALL\nSELECT 20, NULL")
  expect(as('select', {}, two, 'oracle')).toMatch(/FROM dual UNION ALL\n.*FROM dual$/)
  expect(as('deletes', {}, two, 'mysql')).toBe('DELETE FROM `public`.`people` WHERE `id` = 1;\nDELETE FROM `public`.`people` WHERE `id` = 20;')
  expect(as('list', {}, { columns: [id], rows: [['1'], ['1'], ['2']] })).toBe('(1, 2)')
})

it('offers only what can be written', () => {
  expect(canCopyAs('updates', { columns: [id] }, place)).toBe(false)
  expect(canCopyAs('updates', block, place)).toBe(true)
  expect(canCopyAs('deletes', block, { ...place, keys: [] })).toBe(false)
  expect(canCopyAs('select', block, { ...place, engine: 'mongodb' })).toBe(false)
  expect(canCopyAs('list', block, place)).toBe(false)
})
