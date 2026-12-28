import { expect, it } from 'vitest'
import { blankTable, type TableDraft } from '../../src/shared/ddl'
import type { Diagram } from '../../src/shared/diagram'
import { dropKey, dropTable, isPlanned, keepTable, link, nameTaken, noPlan, planProblem, planSql, revive, settle, withPlan, type Plan } from '../../src/shared/draw'
import type { Engine } from '../../src/shared/types'

const there: Diagram = { tables: [{ name: 'shops', columns: [{ name: 'id', type: 'integer', primaryKey: true }, { name: 'city', type: 'text', primaryKey: false }] }, { name: 'staff', columns: [{ name: 'id', type: 'bigint', primaryKey: true }, { name: 'shop', type: 'integer', primaryKey: false }] }], keys: [] }
const table = (name: string, engine: Engine, ...columns: string[]): TableDraft => {
  const t = blankTable(engine)
  return { ...t, name, columns: [t.columns[0]!, ...columns.map((c) => ({ ...t.columns[1]!, id: `${name}-${c}`, name: c }))] }
}
const drawn = (engine: Engine): Plan => [table('orders', engine, 'shop', 'buyer'), table('buyers', engine, 'name', 'best')].reduce((p, t) => keepTable(p, null, t, engine), noPlan())
const linked = (plan: Plan, engine: Engine, from: [string, string], to: [string, string?], on = there): Plan => {
  const next = link(on, plan, engine, 'public', { table: from[0], column: from[1] }, { table: to[0], ...(to[1] ? { column: to[1] } : {}) })
  if (typeof next === 'string') throw new Error(next)
  return next
}

it('makes a table after the ones it points at, with a type that fits', () => {
  const plan = linked(linked(drawn('postgres'), 'postgres', ['orders', 'buyer'], ['buyers']), 'postgres', ['orders', 'shop'], ['shops'])
  const sql = planSql(plan, 'postgres', 'public')
  expect(sql).toHaveLength(2)
  expect(sql[0]).toMatch(/^CREATE TABLE "public"."buyers"/)
  expect(sql[1]).toContain('"shop" integer')
  expect(sql[1]).toContain('"buyer" bigint')
  expect(sql[1]).toContain('FOREIGN KEY ("buyer") REFERENCES "public"."buyers" ("id")')
  const shown = withPlan(there, plan, 'postgres')
  expect([shown.tables.length, shown.keys.length, shown.drawnKeys.length, [...shown.drawn]]).toEqual([4, 2, 2, ['orders', 'buyers']])
})
it('adds keys at the end when tables point at each other', () => {
  const both = (engine: Engine): Plan => linked(linked(drawn(engine), engine, ['orders', 'buyer'], ['buyers']), engine, ['buyers', 'best'], ['orders'])
  expect(planSql(both('postgres'), 'postgres', 'public').at(-1)).toBe('ALTER TABLE "public"."orders" ADD FOREIGN KEY ("buyer") REFERENCES "public"."buyers" ("id")')
  expect(planSql(both('sqlite'), 'sqlite', 'main')).toHaveLength(2)
  expect(planProblem(there, both('duckdb'), 'duckdb')).toMatch(/point at each other/)
  expect(planProblem(there, both('postgres'), 'postgres')).toBeNull()
})
it('says why a key cannot be drawn', () => {
  const at = (engine: Engine, from: [string, string], to: [string, string?]): unknown => link(there, drawn(engine), engine, 'x', { table: from[0], column: from[1] }, { table: to[0], ...(to[1] ? { column: to[1] } : {}) })
  expect(at('sqlite', ['staff', 'shop'], ['shops'])).toMatch(/only when a table is created/)
  expect(at('postgres', ['orders', 'buyer'], ['buyers', 'name'])).toMatch(/unique index/)
  expect(at('postgres', ['orders', 'buyer'], ['orders', 'buyer'])).toMatch(/itself/)
  expect(at('postgres', ['staff', 'shop'], ['shops'])).toMatchObject({ keys: [{ table: 'staff', key: { columns: ['shop'], refTable: 'shops', refColumns: ['id'] } }] })
  expect(link(there, linked(drawn('mysql'), 'mysql', ['orders', 'buyer'], ['buyers']), 'mysql', 'x', { table: 'orders', column: 'buyer' }, { table: 'buyers' })).toMatch(/already/)
})
it('follows new names, and lets go of what is gone', () => {
  const plan = linked(linked(drawn('postgres'), 'postgres', ['orders', 'buyer'], ['buyers']), 'postgres', ['staff', 'shop'], ['buyers'])
  const buyers = plan.tables[1]!
  const next = keepTable(plan, buyers, { ...buyers, name: 'people', columns: buyers.columns.map((c, i) => (i ? c : { ...c, name: 'nr' })) }, 'postgres')
  expect(next.tables[0]!.keys[0]).toMatchObject({ refTable: 'people', refColumns: ['nr'] })
  expect(next.keys[0]!.key).toMatchObject({ refTable: 'people', refColumns: ['nr'] })
  expect(nameTaken(there, next, 'postgres', { ...buyers, name: 'Shops' }, null)).toMatch(/already/)
  const without = dropTable(next, 'people', 'postgres')
  expect([without.tables.length, without.tables[0]!.keys.length, without.keys.length]).toEqual([1, 0, 0])
  expect(dropKey(next, next.keys[0]!.key.id).keys).toEqual([])
})
it('writes the names of Oracle the way the server keeps them', () => {
  const upper: Diagram = { tables: [{ name: 'SHOPS', columns: [{ name: 'ID', type: 'NUMBER(10)', primaryKey: true }] }, { name: 'STAFF', columns: [{ name: 'BOSS', type: 'NUMBER(19)', primaryKey: false }] }], keys: [] }
  let plan = linked(drawn('oracle'), 'oracle', ['ORDERS', 'BUYER'], ['BUYERS'], upper)
  plan = linked(linked(plan, 'oracle', ['BUYERS', 'BEST'], ['ORDERS'], upper), 'oracle', ['STAFF', 'BOSS'], ['BUYERS'], upper)
  const sql = planSql(plan, 'oracle', 'ME').join('\n')
  expect(sql).not.toMatch(/"(?:orders|buyers|buyer|best|id)"/)
  expect(sql).toContain('ALTER TABLE "ME"."STAFF" ADD FOREIGN KEY ("BOSS") REFERENCES "public"."BUYERS" ("ID")')
})
it('keeps only what is not made yet', () => {
  const plan = linked(drawn('postgres'), 'postgres', ['orders', 'buyer'], ['buyers'])
  const half: Diagram = { ...there, tables: [...there.tables, { name: 'orders', columns: [] }] }
  expect(settle(plan, half, 'postgres')).toMatchObject({ tables: [{ name: 'buyers' }], keys: [{ table: 'orders', key: { refTable: 'buyers' } }] })
  const all: Diagram = { tables: [...half.tables, { name: 'buyers', columns: [] }], keys: [{ table: 'orders', columns: ['buyer'], refTable: 'buyers', refColumns: ['id'] }] }
  expect(isPlanned(settle(plan, all, 'postgres'))).toBe(false)
  const again = revive(JSON.stringify(plan))
  expect(again.tables.map((t) => t.name)).toEqual(['orders', 'buyers'])
  expect(again.tables[0]!.columns[0]!.id).not.toBe(plan.tables[0]!.columns[0]!.id)
  expect(revive('nonsense')).toEqual(noPlan())
})
