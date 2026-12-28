import { describe, expect, it } from 'vitest'
import { jsonPath, jsonTree } from '../../src/shared/jsonTree'
import { renameAt } from '../../src/shared/rename'

const table = (name: string, columns: string[]) => ({ schema: 'public', name, columns: columns.map((c) => ({ name: c, type: 'text' })) })
const catalog = { main: 'public', schemas: ['public'], tables: [table('orders', ['id', 'customer_id', 'total']), table('customers', ['id', 'city'])] } as never
/** The | marks the cursor. Gives the query with the name replaced by NEW, or what is wrong. */
const renamed = (text: string): string => {
  const at = text.indexOf('|')
  const sql = text.replace('|', '')
  const found = renameAt(sql, at, 'postgres', catalog)
  if ('problem' in found) return found.problem
  return found.places.reduceRight((out, p) => out.slice(0, p.from) + 'NEW' + out.slice(p.to), sql)
}

describe('renaming a name in a query', () => {
  it('changes the short name of a table and every column that it stands before', () => {
    expect(renamed("SELECT o|.id, o.total, 'o.id' FROM orders o JOIN customers c ON c.id = o.customer_id -- o.id")).toBe("SELECT NEW.id, NEW.total, 'o.id' FROM orders NEW JOIN customers c ON c.id = NEW.customer_id -- o.id")
    expect(renamed('SELECT x.id FROM orders AS |x WHERE X.total > 1')).toBe('SELECT NEW.id FROM orders AS NEW WHERE NEW.total > 1')
    expect(renamed('SELECT |c.id, c.c FROM orders c')).toBe('SELECT NEW.id, NEW.c FROM orders NEW')
    expect(renamed('SELECT o.id FROM orders o; SELECT |o.id FROM customers o')).toBe('SELECT o.id FROM orders o; SELECT NEW.id FROM customers NEW')
  })

  it('changes a query from WITH where it is read', () => {
    expect(renamed('WITH |big AS (SELECT * FROM orders), more AS (SELECT * FROM big b) SELECT big.id FROM big JOIN more ON more.id = big.id')).toBe('WITH NEW AS (SELECT * FROM orders), more AS (SELECT * FROM NEW b) SELECT NEW.id FROM NEW JOIN more ON more.id = NEW.id')
    expect(renamed('WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM |t) SELECT n FROM t')).toBe('WITH RECURSIVE NEW(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM NEW) SELECT n FROM NEW')
  })

  it('changes the short name of a query in brackets', () => {
    expect(renamed('SELECT s.n FROM (SELECT count(*) AS n FROM orders) |s WHERE s.n > 1')).toBe('SELECT NEW.n FROM (SELECT count(*) AS n FROM orders) NEW WHERE NEW.n > 1')
  })

  it('changes a column from AS in the places that use it', () => {
    expect(renamed('SELECT city, count(*) AS |n FROM customers GROUP BY city ORDER BY n DESC')).toBe('SELECT city, count(*) AS NEW FROM customers GROUP BY city ORDER BY NEW DESC')
  })

  it('leaves names alone that belong to the database, or that are not clear', () => {
    expect(renamed('SELECT |total FROM orders')).toMatch(/^Put the cursor/)
    expect(renamed('SELECT id FROM |orders')).toMatch(/^Put the cursor/)
    expect(renamed('SELECT sum(total) AS |total FROM orders ORDER BY total')).toBe('total is also a column of orders, so it is not clear which places to change.')
    expect(renamed('SELECT a AS |b FROM secrets ORDER BY b')).toBe('The columns of secrets are not known, and b may be one of them.')
    expect(renamed('SELECT 1 |')).toMatch(/^Put the cursor/)
  })
})

describe('JSON as a tree', () => {
  it('keeps numbers as they are written, and reads escapes', () => {
    const tree = jsonTree('{"id": 9007199254740993, "a b": [1.50, null, true, "x\\n\\"y\\" {,]"], "e": {}, "l": []}')!
    expect(tree.children.map((c) => [c.key, c.kind, c.text, c.children.length])).toEqual([['id', 'number', '9007199254740993', 0], ['a b', 'array', '', 4], ['e', 'object', '', 0], ['l', 'array', '', 0]])
    expect(tree.children[1]!.children.map((c) => c.text)).toEqual(['1.50', 'null', 'true', 'x\n"y" {,]'])
  })
  it('is nothing for other text', () => { for (const text of ['1', '"a"', '{a: 1}', '', '[1,']) expect(jsonTree(text)).toBeNull() })
  it('writes where a value is', () => { expect(jsonPath(['items', 0, 'first name', 'x'])).toBe('items[0]["first name"].x') })
})
