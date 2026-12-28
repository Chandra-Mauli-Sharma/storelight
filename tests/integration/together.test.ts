import { fork } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { joinOnce } from '../../src/main/combine'
import type { ResultSet } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})
const set = (columns: [string, 'number' | 'text'][], rows: (string | null)[][]): ResultSet => ({ columns: columns.map(([name, kind]) => ({ name, type: kind, kind })), rows, truncated: false, affected: null, durationMs: 1 }) as unknown as ResultSet
const signal = (): AbortSignal => new AbortController().signal
const orders = { name: 'orders', set: set([['customer', 'number'], ['total', 'number']], [['1', '10.5'], ['1', '4.5'], ['2', '7'], ['3', null]]) }
const people = { name: 'people', set: set([['id', 'text'], ['name', 'text']], [['1', 'Asha'], ['2', 'Bo']]) }
const left = async (): Promise<string[]> => (await readdir(tmpdir())).filter((n) => n.startsWith('storelight-join-'))

it('joins results of several databases, and leaves nothing behind', async () => {
  const before = await left()
  const { columns, rows } = await joinOnce([orders, people], 'SELECT p.name, sum(o.total) AS total FROM orders o JOIN people p ON p.id = CAST(o.customer AS TEXT) GROUP BY p.name ORDER BY total DESC', 100, signal())
  expect(columns.map((c) => c.name)).toEqual(['name', 'total'])
  expect(rows.map((r) => [r[0], Number(r[1])])).toEqual([['Asha', 15], ['Bo', 7]])
  expect(await left()).toEqual(before)
})
it('takes a read without rows, and cuts a long answer', async () => {
  const none = { name: 'none', set: set([['id', 'number']], []) }
  expect((await joinOnce([none, people], 'SELECT count(*) FROM people LEFT JOIN none ON none.id = people.id WHERE none.id IS NULL', 100, signal())).rows).toEqual([['2']])
  expect(await joinOnce([orders], 'SELECT * FROM orders', 2, signal())).toMatchObject({ truncated: true, rows: [['1', '10.5'], ['1', '4.5']] })
})
it('refuses what is not one read, also a file of this computer', async () => {
  const before = await left()
  for (const sql of ['DELETE FROM orders', 'SELECT 1; SELECT 2', "ATTACH '/tmp/x.db' AS x", "SELECT load_extension('x')", "SELECT writefile('/tmp/x', 'y')"]) await expect(joinOnce([orders], sql, 10, signal()), sql).rejects.toThrow()
  await expect(joinOnce([orders], 'SELECT nope FROM orders', 10, signal())).rejects.toThrow('nope')
  expect(await left()).toEqual(before)
})
it('stops when the person stops', async () => {
  const job = new AbortController()
  setTimeout(() => job.abort(), 300)
  const began = Date.now()
  await expect(joinOnce([orders], 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n', 10, job.signal)).rejects.toThrow()
  expect(Date.now() - began).toBeLessThan(5000)
})
