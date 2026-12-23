import { expect, it } from 'vitest'
import { entityHints, missingSchemas, type Catalog } from '../../src/shared/entities'
import type { Engine } from '../../src/shared/types'

const catalog: Catalog = {
  main: 'public', schemas: ['public', 'audit', 'later'],
  tables: [
    { schema: 'public', name: 'customers', columns: [{ name: 'id', type: 'int' }, { name: 'name', type: 'text' }, { name: 'City', type: 'text' }] },
    { schema: 'public', name: 'orders', columns: [{ name: 'id' }, { name: 'customer_id' }, { name: 'status', type: "enum('new','it''s paid')" }] },
    { schema: 'public', name: 'order', columns: [{ name: 'x' }] },
    { schema: 'public', name: 'totals', view: true, columns: [{ name: 'sum' }] },
    { schema: 'audit', name: 'log', columns: [{ name: 'at' }] },
  ],
  routines: [{ name: 'city_of', detail: 'function' }],
}
/** `|` is the cursor. */
const at = (text: string, engine: Engine = 'postgres', explicit = false) => {
  const pos = text.indexOf('|')
  return entityHints(text.replace('|', ''), pos, engine, catalog, explicit)
}
const write = (text: string, kind?: string, engine?: Engine) => (at(text, engine)?.hints ?? []).filter((h) => !kind || h.kind === kind).map((h) => h.apply ?? h.label)

it('suggests tables where a table goes', () => {
  for (const sql of ['SELECT * FROM |', 'SELECT * FROM c|', 'SELECT * FROM orders o, c|', 'UPDATE |', 'INSERT INTO |', 'SELECT * FROM orders JOIN c|']) {
    expect(write(sql, 'table'), sql).toEqual(['customers', 'orders', '"order"', 'audit.log'])
    expect(write(sql, 'column'), sql).toEqual([])
  }
  expect(write('SELECT * FROM |', 'view')).toEqual(['totals'])
  expect(write('WITH recent AS (SELECT 1) SELECT * FROM r|', 'table')[0]).toBe('recent')
  expect(write('SELECT * FROM audit.|')).toEqual(['log'])
})

it('suggests the columns of the tables in the statement, also when FROM comes later', () => {
  expect(write('SELECT n| FROM customers', 'column')).toEqual(['id', 'name', '"City"'])
  expect(write('SELECT 1 FROM orders; SELECT * FROM customers WHERE n|; SELECT 2 FROM orders', 'column')).toEqual(['id', 'name', '"City"'])
  expect(write('SELECT * FROM customers c JOIN orders o ON o.customer_id = c.id WHERE s|', 'column')).toEqual(['c.id', 'name', '"City"', 'o.id', 'customer_id', 'status'])
  expect(write('SELECT * FROM (SELECT * FROM orders) x, customers c WHERE c|', 'column')).toContain('name')
  expect(write('INSERT INTO customers (n|', 'column')).toContain('name')
  expect(write('SELECT a| FROM audit.log', 'column')).toEqual(['at'])
})

it('suggests the columns of what stands before the dot', () => {
  expect(write('SELECT o.| FROM orders o')).toEqual(['id', 'customer_id', 'status'])
  expect(write('SELECT c.na| FROM customers c JOIN orders o')).toEqual(['id', 'name', '"City"'])
  expect(write('SELECT audit.log.|')).toEqual(['at'])
  expect(write('SELECT nothing.|')).toEqual([])
})

it('knows columns before there is a FROM, and offers routines', () => {
  expect(at('SELECT na|')!.hints.find((h) => h.label === 'id')!.detail).toBe('customers and 1 more')
  expect(write('SELECT ci|', 'routine')).toEqual(['city_of('])
})

it('suggests the values of an enum inside quotes', () => {
  expect(write("SELECT * FROM orders WHERE status = '|'")).toEqual(['new', "it''s paid"])
  expect(write("SELECT * FROM orders o WHERE o.status IN ('new', 'i|")).toEqual(['new', "it''s paid"])
  expect(at("SELECT * FROM customers WHERE name = '|'")).toBeNull()
})

it('writes quotes only where they are needed', () => {
  expect(write('SELECT * FROM customers WHERE C|', 'column', 'mysql')).toEqual(['id', 'name', 'City'])
  expect(write('SELECT "C|" FROM customers', 'column')).toEqual(['id', 'name', 'City'])
  expect(write('SELECT * FROM "o|', 'table')).toContain('orders"')
})

it('stays quiet in comments, after names and before a word is typed', () => {
  for (const sql of ['-- from c|', 'SELECT |', 'SELECT * FROM orders o|', 'SELECT * FROM orders WHERE id = 1 a|', 'SEL|', "SELECT 'from c|'"]) expect(at(sql), sql).toBeNull()
  expect(at('SELECT | FROM orders', 'postgres', true)).not.toBeNull()
})

it('names the schemas that still have to be read', () => {
  expect(missingSchemas('SELECT * FROM later.', 20, 'postgres', catalog)).toEqual(['later'])
  expect(missingSchemas('SELECT  FROM later.things', 7, 'postgres', catalog)).toEqual(['later'])
  expect(missingSchemas('SELECT * FROM audit.', 20, 'postgres', catalog)).toEqual([])
})
