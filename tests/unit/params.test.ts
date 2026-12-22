import { expect, it } from 'vitest'
import { CARD, cardHeight, layout, mermaid, type Diagram } from '../../src/shared/diagram'
import { fillParams, findParams } from '../../src/shared/params'

it('finds names, and leaves everything that only looks like one', () => {
  const sql = "SELECT ':no', a::text, b[1:n], b[:n], \":no\" -- :no\nFROM t WHERE id = :id AND x IN (:a,:b) AND y > :id LIMIT :count"
  expect(findParams(sql, 'postgres')).toEqual([{ name: 'id', kind: 'text' }, { name: 'a', kind: 'text' }, { name: 'b', kind: 'text' }, { name: 'count', kind: 'number' }])
  expect(findParams('SET @x := 5; SELECT @x:=id, `:no` FROM t # :no', 'mysql')).toEqual([])
})
it('fills in values safely', () => {
  const text = (value: string) => ({ kind: 'text' as const, text: value })
  expect(fillParams('SELECT :a, :b, :c, :d LIMIT :n', 'postgres', { a: text("x' OR 1=1 --"), b: { kind: 'null', text: '' }, c: { kind: 'sql', text: 'now()' }, d: text(':a'), n: { kind: 'number', text: ' 5 ' } }))
    .toBe("SELECT 'x'' OR 1=1 --', NULL, now(), ':a' LIMIT 5")
  expect(() => fillParams('SELECT :a', 'mysql', { a: { kind: 'number', text: '1; DROP' } })).toThrow('is not a number')
})

const table = (name: string, columns = 4) => ({ name, columns: Array.from({ length: columns }, (_, i) => ({ name: i ? `c${i}` : 'id', type: 'int', primaryKey: i === 0 })) })
const key = (from: string, to: string) => ({ table: from, columns: ['c1'], refTable: to, refColumns: ['id'] })
const overlaps = (d: Diagram): string[] => {
  const at = layout(d)
  const boxes = d.tables.map((t) => ({ name: t.name, ...at.get(t.name)!, h: cardHeight(t, d.keys) }))
  return boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) => Math.abs(a.x - b.x) < CARD.width && a.y < b.y + b.h && b.y < a.y + a.h).map((b) => `${a.name}/${b.name}`))
}
it('places every table without overlaps, whatever points at what', () => {
  const small: Diagram = { tables: ['a', 'b', 'c', 'alone'].map((n) => table(n)), keys: [key('b', 'a'), key('c', 'b'), key('a', 'c'), key('b', 'b'), key('b', 'elsewhere')] }
  expect(overlaps(small)).toEqual([])
  const names = Array.from({ length: 400 }, (_, i) => `t${i}`)
  const large: Diagram = { tables: names.map((n, i) => table(n, 1 + (i % 40))), keys: names.slice(1, 320).map((n, i) => key(n, `t${(i * 7) % (i + 1)}`)) }
  expect(layout(large).size).toBe(400)
  expect(overlaps(large)).toEqual([])
  const chain = layout({ tables: [table('child'), table('parent')], keys: [key('child', 'parent')] })
  expect(chain.get('child')!.x).toBeGreaterThan(chain.get('parent')!.x)
})
it('writes Mermaid', () => {
  expect(mermaid({ tables: [table('a b', 2), table('c', 1)], keys: [key('a b', 'c')] })).toBe('erDiagram\n  a_b {\n    int id PK\n    int c1 FK\n  }\n  c {\n    int id PK\n  }\n  c ||--o{ a_b : "c1"')
})
