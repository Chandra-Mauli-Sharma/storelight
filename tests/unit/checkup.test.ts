import { describe, expect, it } from 'vitest'
import { createIndexSql, findingsOf, sizeText, usedUp, type CheckIndex, type CheckReport } from '../../src/shared/checkup'
import { builtIn, shortProblem } from '../../src/shared/snippets'

const index = (name: string, columns: string[], more: Partial<CheckIndex> = {}): CheckIndex => ({ table: 't', name, columns, primary: false, unique: false, needed: false, plain: true, finds: true, bytes: 8192, uses: 5, ...more })
const report = (indexes: CheckIndex[], more: Partial<CheckReport> = {}): CheckReport => ({ tables: [{ name: 't', rows: 10, bytes: 100, hasKey: true }], indexes, keys: [], counters: [], since: null, ...more })
const found = (indexes: CheckIndex[], more: Partial<CheckReport> = {}) => findingsOf(report(indexes, more), 'public', 'postgres').map((f) => `${f.kind}: ${f.what}`)

describe('check-up', () => {
  it('keeps one of two indexes that are the same', () => {
    expect(found([index('b', ['x']), index('a', ['x'])])).toEqual(['double: b on x. a on x does the same work.'])
    expect(found([index('a', ['x']), index('b', ['x'], { unique: true })])).toEqual(['double: a on x. b on x does the same work.'])
    expect(found([index('a', ['x'], { needed: true }), index('b', ['x'])])).toEqual(['double: b on x. a on x does the same work.'])
  })
  it('leaves alone what another index cannot replace', () => {
    expect(found([index('a', ['x'], { unique: true }), index('b', ['x', 'y'])])).toEqual([])
    expect(found([index('a', ['x'], { unique: true }), index('b', ['x', 'y'], { unique: true })])).toEqual([])
    expect(found([index('a', ['y']), index('b', ['x', 'y'])])).toEqual([])
    expect(found([index('a', ['x']), index('b', ['x', 'y'], { plain: false })])).toEqual([])
    expect(found([index('a', ['x'], { needed: true }), index('b', ['x', 'y'])])).toEqual([])
  })
  it('calls an index unused only when nothing needs it', () => {
    expect(found([index('a', ['x'], { uses: 0 }), index('b', ['y'], { uses: null }), index('c', ['z'], { uses: 0, unique: true })])).toEqual(['unused: a on x'])
    expect(found([index('a', ['x'], { uses: 0 })], { keys: [{ table: 't', columns: ['x'], refTable: 'p' }] })).toEqual([])
    // Dropping a makes b needed, so b is not listed too.
    expect(found([index('a', ['x'], { uses: 0 }), index('b', ['x', 'y'], { uses: 0 })])).toEqual(['double: a on x. b on x, y does the same work.'])
    expect(found([index('a', ['x'], { uses: 0 })], { tables: [{ name: 't', rows: 0, bytes: 0, hasKey: true }] })).toEqual([])
  })
  it('takes the columns of a foreign key in any order', () => {
    const keys = [{ table: 't', columns: ['a', 'b'], refTable: 'p' }]
    expect(found([index('i', ['b', 'a', 'c'])], { keys })).toEqual([])
    expect(found([index('i', ['a', 'c', 'b'])], { keys: [...keys, { ...keys[0]!, refTable: 'q' }] })).toEqual(['no-index: a, b points at p'])
  })
  it('knows how much of its numbers a column used', () => {
    expect(usedUp({ table: 't', column: 'id', type: 'integer', last: '2147483647' }, 'postgres')).toBe(1)
    expect(usedUp({ table: 't', column: 'id', type: 'int unsigned', last: '2147483647' }, 'mysql')).toBeCloseTo(0.5, 3)
    expect(usedUp({ table: 't', column: 'id', type: 'bigint(20)', last: '9223372036854775807' }, 'mysql')).toBe(1)
    expect(usedUp({ table: 't', column: 'id', type: 'decimal(9,0)', last: '5' }, 'mssql')).toBeNull()
  })
  it('writes names and sizes', () => {
    expect(createIndexSql('my s', 't', ['a b'], 'postgres', false)).toBe('CREATE INDEX CONCURRENTLY "t_a b_idx" ON "my s"."t" ("a b");')
    expect([0, 1023, 1536, 5_000_000_000].map(sizeText)).toEqual(['0 B', '1023 B', '1.5 KB', '4.7 GB'])
  })
})
describe('snippets', () => {
  it('checks short names', () => {
    expect(shortProblem('late', [])).toBeNull()
    expect(shortProblem('Late', ['late'])).toContain('Another')
    expect(shortProblem('a b', [])).toContain('2 to 30')
    expect(builtIn('mssql')[0]!.text).toContain('TOP 100')
    expect(builtIn('redis')).toEqual([])
  })
})
