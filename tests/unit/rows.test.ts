import { describe, expect, it } from 'vitest'
import { formatter } from '../../src/shared/export'
import { browseSql, changeSql } from '../../src/shared/rows'
import type { BrowseRequest, ResultColumn, TableColumn, TableDetail } from '../../src/shared/types'

const col = (name: string, type: string, kind: TableColumn['kind']): TableColumn => ({
  name, type, kind, nullable: true, default: null, primaryKey: name === 'id', generated: false, autoIncrement: false, comment: '',
})
const detail: TableDetail = {
  schema: 'shop', name: 'items', kind: 'table', indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['id'],
  columns: [col('id', 'bigint', 'number'), col('name', 'varchar(50)', 'text'), col('price', 'double', 'number')],
}
const request: BrowseRequest = { schema: 'shop', table: 'items', filters: [], rawWhere: '', sort: null, limit: 10, offset: 20 }

describe('browseSql', () => {
  it('always ends the order with the key', () => {
    expect(browseSql({ ...request, sort: { column: 'name', descending: true } }, detail, 'mysql')).toBe(
      'SELECT * FROM `shop`.`items` ORDER BY `name` DESC, `id` LIMIT 10 OFFSET 20',
    )
  })
  it('treats wildcards in a filter as plain text', () => {
    expect(browseSql({ ...request, filters: [{ column: 'name', op: 'contains', value: '50%_!' }] }, detail, 'postgres')).toContain(`ILIKE '%50!%!_!!%' ESCAPE '!'`)
  })
  it('refuses unknown columns', () => {
    expect(() => browseSql({ ...request, filters: [{ column: 'x"y', op: '=', value: '1' }] }, detail, 'mysql')).toThrow()
  })
  it('closes the bracket after a comment in a raw filter', () => {
    expect(browseSql({ ...request, rawWhere: 'id > 1 -- note' }, detail, 'mysql')).toContain('(id > 1 -- note\n)')
  })
})

describe('changeSql', () => {
  it('checks the value the user saw, except for inexact types', () => {
    const base = { type: 'update' as const, key: { id: '1' } }
    expect(changeSql({ ...base, set: { name: 'b' }, before: { name: 'a' } }, detail, 'mysql')).toBe(
      "UPDATE `shop`.`items` SET `name` = 'b' WHERE `id` = 1 AND `name` = 'a'",
    )
    expect(changeSql({ ...base, set: { name: 'b' }, before: { name: null } }, detail, 'mysql')).toContain('AND `name` IS NULL')
    expect(changeSql({ ...base, set: { price: '2' }, before: { price: '1.1' } }, detail, 'mysql')).toBe('UPDATE `shop`.`items` SET `price` = 2 WHERE `id` = 1')
  })
  it('refuses to edit a table without a key', () => {
    expect(() => changeSql({ type: 'delete', key: {} }, { ...detail, rowKey: [] }, 'mysql')).toThrow(/primary key/)
    expect(() => changeSql({ type: 'delete', key: {} }, detail, 'mysql')).toThrow(/missing/)
  })
})

describe('formatter', () => {
  const columns: ResultColumn[] = [
    { name: 'id', type: 'bigint', kind: 'number' }, { name: 'id', type: 'text', kind: 'text' }, { name: 'j', type: 'json', kind: 'json' },
  ]
  const rows = [['9223372036854775807', 'a,"b"\n', '{"x":1}'], ['7', '', null]]
  const run = (format: 'csv' | 'json' | 'sql'): string => {
    const f = formatter(format, 'mysql', { schema: 's', name: 't' })
    return f.open(columns) + f.rows(rows.slice(0, 1)) + f.rows(rows.slice(1)) + f.close()
  }
  it('writes CSV that separates NULL from empty', () => expect(run('csv')).toBe('id,id,j\r\n9223372036854775807,"a,""b""\n","{""x"":1}"\r\n7,"",\r\n'))
  it('writes valid JSON without losing digits', () =>
    expect(JSON.parse(run('json'))).toEqual([{ id: '9223372036854775807', id_2: 'a,"b"\n', j: { x: 1 } }, { id: 7, id_2: '', j: null }]))
  it('writes INSERT statements', () => expect(run('sql')).toContain("(7, '', NULL);"))
})
