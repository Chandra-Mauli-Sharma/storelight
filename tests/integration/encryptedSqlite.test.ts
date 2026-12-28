import { fork } from 'node:child_process'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, draftFrom } from '../../src/shared/ddl'
import type { Cell, ConnectionProfile } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})
const profile = (file: string): ConnectionProfile => ({
  id: 'x', name: 'test', engine: 'sqlite', host: '', port: 1, user: '', database: '', file, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const PASSWORD = "it's blue"
let folder: string
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'encrypted-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

// Both files were made by SQLCipher itself, 4.12, the second with cipher_compatibility = 3.
describe.each(['sqlcipher4', 'sqlcipher3'])('%s', (name) => {
  let ws: Workspace
  let file: string
  const rows = async (sql: string, key = 'check', manualCommit = false): Promise<Cell[][]> => {
    const last = (await ws.run(key, sql, { database: 'main', maxRows: 1000, manualCommit })).outcomes.at(-1)!
    if (last.error) throw new Error(last.error.message)
    return last.results[0]!.rows
  }
  beforeAll(async () => {
    file = join(folder, `${name}.db`)
    await cp(join(import.meta.dirname, `../fixtures/${name}.db`), file)
    ws = new Workspace(profile(file), { password: PASSWORD })
  })
  afterAll(() => ws.close())

  it('asks for a password, and says when it does not fit', async () => {
    await expect(new Workspace(profile(file), {}).connect()).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED', message: 'This file is encrypted. Enter its password.' } })
    await expect(new Workspace(profile(file), { password: 'red' }).connect()).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED', message: 'The password does not fit this file.' } })
  })
  it('reads values just as from a plain file', async () => {
    await ws.connect()
    expect(await rows('SELECT * FROM pets ORDER BY id')).toEqual([['1', 'Rex', '12.0', '0x0AFF'], ['2', 'Mia', '3.5', null], ['9007199254740993', 'Bo', null, null]])
    await expect(rows('SELECT colour FROM pets')).rejects.toThrow('no such column: colour')
  })
  it('changes rows, undoes a transaction and changes a table', async () => {
    await rows("UPDATE pets SET name = 'Max' WHERE id = 1", 'tab')
    await rows('DELETE FROM pets', 'tab', true)
    expect(await rows('SELECT COUNT(*) FROM pets', 'tab', true)).toEqual([['0']])
    await ws.endTransaction('tab', 'rollback')
    expect(await rows('SELECT name FROM pets ORDER BY id')).toEqual([['Max'], ['Mia'], ['Bo']])
    const before = draftFrom(await ws.describe('main', 'main', 'pets'), 'sqlite', await ws.catalog('main', (x) => x.definition('main', { name: 'pets', kind: 'table' })))
    const after = structuredClone(before)
    after.columns[1]!.type = 'varchar(40)'
    await ws.applySchema('main', alterTableSql('main', before, after, 'sqlite'))
    expect((await rows("SELECT sql FROM sqlite_schema WHERE name = 'pets'"))[0]![0]).toContain('varchar(40)')
    expect(await rows('SELECT COUNT(*) FROM pets')).toEqual([['3']])
  })
  it('makes a backup that has the same password', async () => {
    const copy = join(folder, `${name}-copy.db`)
    await ws.backupSqlite(copy, new AbortController().signal)
    expect((await readFile(copy)).includes('Mia')).toBe(false)
    expect((await readFile(file)).includes('Mia')).toBe(false)
    const other = new Workspace(profile(copy), { password: PASSWORD })
    await other.connect()
    const { outcomes } = await other.run('t', 'SELECT COUNT(*) FROM pets', { database: 'main', maxRows: 10, manualCommit: false })
    expect(outcomes[0]!.results[0]!.rows).toEqual([['3']])
    await other.close()
  })
})
