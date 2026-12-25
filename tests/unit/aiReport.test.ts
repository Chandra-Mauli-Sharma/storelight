import { expect, it } from 'vitest'
import { chosen, countUp, outcomeOf, reportMarkdown, reportTable, withoutValues } from '../../src/shared/aiReport'
import type { HistoryEntry } from '../../src/shared/types'

const entry = (id: string, sql: string, more: Partial<HistoryEntry> = {}): HistoryEntry => ({ id, at: 1000, connectionId: 'a', connectionName: 'Shop', database: 'shop', sql, durationMs: 1, ok: true, rows: 1, source: 'Claude', ...more })
const all = [
  entry('1', "UPDATE t SET mail = 'asha@example.com' WHERE id = 42", { decision: 'approved', reason: 'Fix asha', at: 5000 }),
  entry('2', 'DELETE FROM t WHERE id = 7', { decision: 'trusted', undone: true, at: 4000 }),
  entry('3', 'DROP TABLE t', { decision: 'declined', ok: false, rows: null, error: 'The user did not approve this statement.', at: 3000 }),
  entry('4', "SELECT * FROM t WHERE a = 'x|y'", { at: 2000 }),
  entry('5', 'SELECT nope', { ok: false, rows: null, error: 'no column "nope"', connectionId: 'b' }),
  entry('6', '-- Searched 5 tables of shop for "asha"', { rows: null }),
]
const engineOf = (id: string) => (id === 'a' ? 'postgres' as const : undefined)
const choice = { from: 0, connection: '', what: 'all' as const, values: false }

it('takes values out of statements', () => {
  expect(withoutValues("UPDATE t2 SET mail = 'it''s', n = -1.5e3 WHERE \"id 9\" = 42 -- for asha 17", 'postgres')).toBe('UPDATE t2 SET mail = ?, n = -? WHERE "id 9" = ?')
  expect(withoutValues("SELECT $tag$asha$tag$, 0xFF, t.c1 FROM t LIMIT 5", 'postgres')).toBe('SELECT ?, ?, t.c1 FROM t LIMIT ?')
  expect(withoutValues('SELECT "asha" FROM t', 'mysql')).not.toContain('asha')
  expect(withoutValues('db.t.updateOne({ mail: "a@b.c", "n": 5 }, { $set: { ok: 1 } })', 'mongodb')).toBe('db.t.updateOne({ mail: ?, "n": ? }, { $set: { ok: ? } })')
  expect(withoutValues('SET user:42 asha', 'redis')).toBe('SET …')
  expect(withoutValues(all[5]!.sql, 'postgres')).toBe('-- Searched 5 tables of shop for ?')
})
it('chooses, counts and names what happened', () => {
  const ids = (more: object): string[] => chosen(all, { ...choice, ...more }, engineOf).map((h) => h.id)
  expect(ids({})).toHaveLength(6)
  expect(ids({ what: 'changes' })).toEqual(['1', '2'])
  expect(ids({ what: 'stopped' })).toEqual(['3', '5'])
  expect(ids({ from: 2500 })).toEqual(['1', '2', '3'])
  expect(ids({ connection: 'b' })).toEqual(['5'])
  expect(countUp(all, engineOf)).toEqual({ reads: 2, changes: 2, declined: 1, failed: 1, undone: 1, tools: ['Claude'] })
  expect(all.map(outcomeOf)).toEqual(['Approved', 'Allowed for a while, then undone', 'Declined', 'Done', 'Failed or refused', 'Done'])
})
it('keeps values, reasons and messages back until asked', () => {
  const quiet = reportMarkdown(all, false, engineOf, 'Report') + JSON.stringify(reportTable(all, false, engineOf))
  for (const word of ['asha', '42', 'x|y', 'no column']) expect(quiet).not.toContain(word)
  const text = reportMarkdown(all, true, engineOf, 'Report')
  expect(text).toContain("`SELECT * FROM t WHERE a = 'x\\|y'`")
  expect(text).toContain('Fix asha')
  expect(text).toContain('2 changes (1 undone), 1 declined, 1 failed or refused, 2 reads.')
  const lines = text.split('\n').filter((l) => l.startsWith('|'))
  expect(new Set(lines.map((l) => l.replaceAll('\\|', '').split('|').length))).toEqual(new Set([11]))
})
