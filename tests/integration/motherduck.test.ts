import { fork } from 'node:child_process'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { closeDuckdb, createDuckdb, setDuckdbProcess } from '../../src/core/duckdb'
import type { DuckRequest } from '../../src/core/duckdbHost'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'

/** What DuckDB was asked to open. MotherDuck needs an account, so a file stands in for the database there, and all the rest is the same. */
const opened: { path: string; token?: string }[] = []
let folder: string
let file: string
setDuckdbProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/duckdbHost.ts'), { silent: true })
  return {
    send: (m: DuckRequest) => {
      if (!child.connected) return
      if (m.op !== 'open' || !m.path.startsWith('md:')) return void child.send(m)
      const { token, ...rest } = m
      opened.push({ path: m.path, ...(token ? { token } : {}) })
      child.send({ ...rest, path: file })
    },
    onMessage: (l) => void child.on('message', (m) => l(m as never)), onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})
const profile = (extra: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'test', engine: 'duckdb', host: '', port: 1, user: '', database: '', file: 'md:shop', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0, ...extra,
})
const run = async (ws: Workspace, sql: string) => (await ws.run('t', sql, { database: 'shop', maxRows: 100, manualCommit: false })).outcomes.at(-1)!

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'motherduck-'))
  file = join(folder, 'shop.duckdb')
  await createDuckdb(file)
})
afterAll(async () => { await closeDuckdb(); await rm(folder, { recursive: true, force: true }) })

it('asks for a token, because DuckDB would open a browser without one', async () => {
  await expect(new Workspace(profile(), {}).connect()).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED' } })
  expect(opened).toEqual([])
})

it('opens one database with the token, and never puts the token into the address', async () => {
  const ws = new Workspace(profile(), { password: ' token-1 ' })
  expect(await ws.connect()).toMatchObject({ flavor: 'DuckDB', service: 'MotherDuck', encrypted: true, database: 'shop', databases: ['shop'], schemas: ['main'] })
  expect(opened[0]).toEqual({ path: 'md:shop?attach_mode=single', token: 'token-1' })
  await run(ws, "CREATE TABLE pens (id INTEGER PRIMARY KEY, name VARCHAR); INSERT INTO pens VALUES (1, 'red'), (2, 'blue')")
  // What a tab attaches is not taken for the database.
  await run(ws, "ATTACH ':memory:' AS other; USE other")
  expect((await ws.catalog('shop', (s) => s.listObjects('main'))).map((o) => o.name)).toEqual(['pens'])
  expect((await ws.describe('shop', 'main', 'pens')).rowKey).toEqual(['id'])
  const copy = join(folder, 'copy.duckdb')
  await ws.backupDuckdb(copy, new AbortController().signal)
  await access(copy)
  await ws.close()
})

it('changes nothing on a read-only connection', async () => {
  const ws = new Workspace(profile({ readOnly: true }), { password: 'token-1' })
  await expect(run(ws, 'DELETE FROM pens')).rejects.toThrow('This connection is read-only')
  await ws.backupDuckdb(join(folder, 'second.duckdb'), new AbortController().signal)
  expect((await run(ws, 'SELECT count(*) FROM pens')).results[0]!.rows).toEqual([['2']])
  await ws.close()
})
