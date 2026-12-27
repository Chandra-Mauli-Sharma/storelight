import { describe, expect, it } from 'vitest'
import { carryView, convertKeys, copyReport, viewBody } from '../../src/shared/convert'
import type { KeyDraft } from '../../src/shared/ddl'

const key = (over: Partial<KeyDraft> = {}): KeyDraft => ({ id: 'k', from: 'up', name: 'up', columns: ['thing'], refSchema: 'shop', refTable: 'things', refColumns: ['id'], onDelete: 'CASCADE', ...over })

describe('foreign keys for another kind of database', () => {
  it('carries a key over with the names of that side', () => {
    const made = convertKeys('child', [key()], 'mysql', 'oracle', { from: 'shop', to: 'SHOP' }, () => true)
    expect(made.notes).toEqual([])
    expect(made.keys.map(({ id: _id, ...k }) => k)).toEqual([{ from: null, name: 'CHILD_UP', columns: ['THING'], refSchema: 'SHOP', refTable: 'THINGS', refColumns: ['ID'], onDelete: 'CASCADE' }])
  })
  it('does not put the name of the table in front twice', () => {
    expect(convertKeys('child', [key({ name: 'child_up' })], 'mssql', 'postgres', { from: 'shop', to: 'b' }, () => true).keys[0]!.name).toBe('child_up')
  })
  it('leaves out a key to a table that is not there, and says so', () => {
    expect(convertKeys('child', [key()], 'mysql', 'postgres', { from: 'shop', to: 'b' }, () => false)).toEqual({ keys: [], notes: ['Foreign key up is left out, because things is not copied'] })
    expect(convertKeys('child', [key({ refSchema: 'other' })], 'postgres', 'mysql', { from: 'shop', to: 'b' }, () => true).notes).toEqual(['Foreign key up is left out, because other.things is not copied'])
  })
  it('says when a rule has no match there', () => {
    const made = convertKeys('child', [key({ onDelete: 'SET DEFAULT' })], 'postgres', 'mysql', { from: 'shop', to: 'b' }, () => true)
    expect(made.keys[0]!.onDelete).toBe('NO ACTION')
    expect(made.notes).toEqual(['Foreign key up: ON DELETE SET DEFAULT becomes NO ACTION'])
  })
  it('has no keys for databases that take none later', () => {
    expect(convertKeys('child', [key()], 'mysql', 'duckdb', { from: 'shop', to: 'main' }, () => true)).toEqual({ keys: [], notes: ['Foreign keys are left out'] })
    expect(convertKeys('child', [], 'mysql', 'duckdb', { from: 'shop', to: 'main' }, () => true)).toEqual({ keys: [], notes: [] })
  })
})

describe('a view for another kind of database', () => {
  const MYSQL = "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `named` AS select `c`.`id` AS `id`,`t`.`name` AS `thing` from (`shop`.`child` `c` join `shop`.`things` `t` on((`t`.`id` = `c`.`thing`))) where (`t`.`name` <> 'x\\'y `as` is')"
  it('finds the query', () => {
    expect(viewBody('CREATE VIEW v (a, b) AS\n  WITH x AS (SELECT 1) SELECT * FROM x;')).toBe('WITH x AS (SELECT 1) SELECT * FROM x')
    expect(viewBody('CREATE OR REPLACE VIEW "as" AS (SELECT 1) WITH CASCADED CHECK OPTION')).toBe('(SELECT 1)')
    expect(viewBody('nothing')).toBeNull()
  })
  it('quotes names as the other side does, takes the schema off, and keeps text as it is meant', () => {
    expect(carryView('named', MYSQL, 'mysql', 'postgres', { from: 'shop', to: 'b' })).toBe(
      `CREATE VIEW "b"."named" AS\nselect "c"."id" AS "id","t"."name" AS "thing" from ("child" "c" join "things" "t" on(("t"."id" = "c"."thing"))) where ("t"."name" <> 'x''y \`as\` is')`)
    expect(carryView('named', MYSQL, 'mysql', 'mssql', { from: 'shop', to: 'dbo' })).toContain('select [c].[id] AS [id]')
    expect(carryView('named', MYSQL, 'mysql', 'oracle', { from: 'shop', to: 'SHOP' })).toContain('CREATE VIEW "SHOP"."NAMED" AS\nselect "C"."ID" AS "ID"')
  })
  it('takes off what only PostgreSQL writes', () => {
    const made = carryView('v', `CREATE VIEW v AS SELECT t.name, t.day::date AS d FROM copy_a.things t WHERE t.name::text <> 'a::text'::text AND t.kind = 'b'::character varying(3)`, 'postgres', 'mysql', { from: 'copy_a', to: 'x' })
    expect(made).toBe("CREATE VIEW `x`.`v` AS\nSELECT t.name, t.day::date AS d FROM things t WHERE t.name <> 'a::text' AND t.kind = 'b'")
  })
  it('moves a view to another schema of the same kind', () => {
    expect(carryView('v', 'CREATE VIEW [dbo].[v] AS SELECT [id] FROM [dbo].[things]', 'mssql', 'mssql', { from: 'dbo', to: 'next' })).toBe('CREATE VIEW [next].[v] AS\nSELECT [id] FROM [next].[things]')
  })
})

it('writes down what a move did', () => {
  const text = copyReport([
    { table: 'things', status: 'copied', rows: 2, created: true, notes: ['kind: the default is left out'], differs: [] },
    { table: 'child', status: 'copied', rows: 1, created: true, notes: [], differs: ['price: adds up to 2 here and 3 there'] },
    { table: 'named', kind: 'view', status: 'failed', rows: 0, created: false, notes: [], error: 'no such function', sql: 'CREATE VIEW named AS SELECT 1' },
  ], 'Shop, shop', 'File, main', new Date('2026-12-28T05:06:00Z'))
  expect(text).toContain('# Shop, shop to File, main\n\n2026-12-28 05:06 UTC. 2 of 2 tables copied, 3 rows.')
  expect(text).toContain('- **things**: 2 rows, the same on both sides\n  - kind: the default is left out')
  expect(text).toContain('- **child**: 1 row, not the same on both sides\n  - price: adds up to 2 here and 3 there')
  expect(text).toContain('## Views to write again\n\n### named\n\nno such function\n\n```sql\nCREATE VIEW named AS SELECT 1\n```')
})
