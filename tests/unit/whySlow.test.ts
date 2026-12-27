import { describe, expect, it } from 'vitest'
import { added } from '../../src/core/whySlow'
import type { ServerProcess, SlowQuery } from '../../src/shared/types'
import { causesOf, holders, names, patternOf, type SlowFacts } from '../../src/shared/whySlow'

const one = (id: string, p: Partial<ServerProcess> = {}): ServerProcess => ({ id, user: 'app', from: '10.0.0.4', database: 'shop', app: '', state: 'running', detail: '', seconds: 3, sql: 'SELECT 1', blockedBy: [], ...p })
const query = (sql: string, ms: number, calls = 1, more: Partial<SlowQuery> = {}): SlowQuery => ({ sql, database: 'shop', user: '', calls, ms, longest: null, read: 0, readsPages: false, given: 0, ...more })
const facts = (f: Partial<SlowFacts>): SlowFacts => ({ engine: 'mysql', span: 4, roundTrip: 1, processes: [], hot: [], scans: [], altered: [], stale: [], wanted: [], unseen: [], ...f })

describe('what makes a server slow', () => {
  it('follows locks back to the one that holds the first', () => {
    const list = [one('1', { state: 'transaction', seconds: 240, sql: 'UPDATE a SET b = 1' }), one('2', { blockedBy: ['1'] }), one('3', { blockedBy: ['2'], seconds: 90 }), one('4')]
    expect(holders(list).map((h) => [h.process.id, h.waiting.map((w) => w.id)])).toEqual([['1', ['2', '3']]])
    const [first] = causesOf(facts({ processes: list })).causes
    expect(first!.title).toBe('Connection 1 holds a lock that 2 other connections wait for')
    expect(first!.detail).toContain('silent for 4 minutes')
  })
  it('says so when two wait for each other', () => {
    const { causes } = causesOf(facts({ processes: [one('1', { blockedBy: ['2'] }), one('2', { blockedBy: ['1'] })] }))
    expect(causes.map((c) => c.title)).toEqual(['2 connections wait for a lock'])
  })
  it('sees a crowd with one query, and work on a table', () => {
    const { causes } = causesOf(facts({ processes: [...[1, 2, 3, 4].map((n) => one(`${n}`, { sql: `SELECT * FROM orders WHERE id = ${n}` })), one('9', { sql: 'ALTER TABLE orders ADD COLUMN x int', seconds: 130 })] }))
    expect(causes.map((c) => c.kind)).toEqual(['crowd', 'running'])
    expect(causes[1]!.title).toBe('A table, an index or a backup has been worked on for 2 minutes')
  })
  it('names the busy query and its table, and leaves out tables that nobody uses now', () => {
    const { causes, busy } = causesOf(facts({
      hot: [query('SELECT * FROM shop.orders WHERE note = ?', 6000, 3, { read: 900_000, given: 3 }), query('SELECT 2', 100)],
      scans: [{ schema: 'shop', table: 'orders', times: null, rows: 900_000 }], altered: [{ table: 'orders', hours: 2 }, { table: 'order', hours: 1 }],
    }))
    expect(busy).toBeCloseTo(1.525)
    expect(causes.map((c) => c.kind)).toEqual(['hot', 'scan', 'altered'])
    expect(causes[0]!.title).toBe('One query took 98% of the time of all queries just now')
    expect(causes[2]!.title).toBe('orders was changed 2 hours ago')
  })
  it('finds nothing on a quiet server, and says when it is full or far away', () => {
    expect(causesOf(facts({ processes: [one('1', { state: 'idle', seconds: 9000 }), one('2', { state: 'transaction', seconds: 5 })], hot: [query('SELECT 1', 3)] })).causes).toEqual([])
    expect(causesOf(facts({ connections: { used: 150, most: 151 }, roundTrip: 180 })).causes.map((c) => c.kind)).toEqual(['connections', 'far'])
  })
  it('knows a table by its whole name', () => {
    expect(names('select 1 from `Orders` o', 'orders')).toBe(true)
    expect(names('select 1 from orders_old', 'orders')).toBe(false)
    expect(patternOf("SELECT a1 FROM t WHERE x IN (1, 2,3) AND y = 'it''s'")).toBe('SELECT a1 FROM t WHERE x IN (?) AND y = ?')
  })
  it('counts only what was added between two looks', () => {
    const before = [query('SELECT * FROM a WHERE id = 1', 1000, 10, { read: 50 }), query('SELECT * FROM b', 500, 5)]
    const after = [query('SELECT * FROM a WHERE id = 7', 1600, 13, { read: 80 }), query('SELECT * FROM b', 500, 5), query('SELECT * FROM c', 40, 2)]
    expect(added(before, after).map((q) => [q.sql.slice(14, 15), q.ms, q.calls, q.read])).toEqual([['a', 600, 3, 30], ['c', 40, 2, 0]])
    // A new one at the end of a full list was most likely there before.
    expect(added(before, [query('SELECT * FROM d', 501, 5)], 2).map((q) => Math.round(q.ms))).toEqual([1])
  })
})
