import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { Workspace } from '../../src/core/workspace'
import { startServer } from '../../src/server/index'
import type { TeamConnection, TeamEntry, TeamForm, TeamFormResult, TeamGrant, TeamPerson, TeamRequest, TeamStatus, TeamTool } from '../../src/shared/team'
import type { BrowsePage, ConnectionProfile, Engine, ProfileSummary, RunReport, SavedRows } from '../../src/shared/types'

const base = (engine: Engine, port: number, user: string, password: string, database: string): { profile: ConnectionProfile; password: string } => ({
  password,
  profile: {
    id: engine, name: `Shop on ${engine}`, engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
    ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 30_000,
  },
})
const SERVERS = [base('postgres', 54321, 'postgres', 'testpw', 'shop'), base('mysql', 33061, 'root', 'testpw', 'shop'), base('mssql', 14331, 'sa', 'Test-pw-1', 'tempdb')]
const NOTHING = { tables: [], columns: [] }
const everyone = (access: TeamGrant['access'], more: Partial<TeamGrant> = {}): TeamGrant => ({ person: '*', access, approves: false, hidden: NOTHING, ...more })

let folder: string
let running: Awaited<ReturnType<typeof startServer>>
let told = ''
let at: string
const start = async (reset = ''): Promise<void> => {
  told = ''
  running = await startServer({ folder, host: '127.0.0.1', port: 0, url: '', key: '', pages: join(folder, 'pages'), version: '9.9.9', reset, tell: (t) => { told += `${t}\n` } })
  at = `http://127.0.0.1:${running.port}`
}
type Reply = { ok: boolean; value?: unknown; error?: { message: string; code?: string } }
class Visitor {
  cookie = ''
  async post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Reply }> {
    const r = await fetch(at + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie: this.cookie, ...headers }, body: JSON.stringify(body) })
    const set = r.headers.get('set-cookie')
    if (set) { expect(set).toMatch(/HttpOnly; SameSite=Strict/); this.cookie = set.split(';')[0]! }
    return { status: r.status, body: await r.json() as Reply }
  }
  async call<T>(name: string, ...args: unknown[]): Promise<T> {
    const { body } = await this.post('/api/request', { name, args, page: 'p1' })
    if (!body.ok) throw Object.assign(new Error(body.error!.message), { code: body.error!.code })
    return body.value as T
  }
}
const [admin, asha, ravi, nobody] = [new Visitor(), new Visitor(), new Visitor(), new Visitor()]
const people: Record<string, TeamPerson> = {}
const table = `team_${process.pid}`
const own = SERVERS.map((s) => new Workspace(s.profile, { password: s.password }))
const direct = async (i: number, sql: string): Promise<(string | null)[][]> => {
  const { outcomes } = await own[i]!.run('t', sql, { database: SERVERS[i]!.profile.database, maxRows: 100, manualCommit: false })
  const failed = outcomes.find((o) => o.error)
  if (failed) throw new Error(failed.error!.message)
  return outcomes.at(-1)!.results.at(-1)?.rows as (string | null)[][]
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'storelight-team-'))
  await mkdir(join(folder, 'pages'))
  await writeFile(join(folder, 'pages', 'index.html'), 'the page')
  await start()
  expect(await (await fetch(at)).text()).toBe('the page')
  for (const i of SERVERS.keys()) await direct(i, `CREATE TABLE ${table} (id int PRIMARY KEY, name varchar(40), email varchar(80)); INSERT INTO ${table} VALUES (1, 'Asha', 'asha@shop.in'), (2, 'Ravi', 'ravi@shop.in'), (3, 'Meera', 'meera@shop.in')`)
})
afterAll(async () => {
  await running?.stop()
  for (const i of SERVERS.keys()) { await direct(i, `DROP TABLE ${table}`).catch(() => {}); await own[i]!.close() }
  await rm(folder, { recursive: true, force: true })
})

it('lets no one in without a password, and gives the first link to who started it', async () => {
  expect((await nobody.post('/api/request', { name: 'listProfiles', args: [], page: 'x' })).status).toBe(401)
  expect((await fetch(`${at}/api/events`)).status).toBe(401)
  const token = /#invite=([\w-]+)/.exec(told)![1]!
  expect((await admin.post('/api/accept', { token, password: 'short' })).body.error!.message).toContain('at least 10')
  expect((await admin.post('/api/accept', { token, password: 'a long password' })).body.ok).toBe(true)
  expect((await nobody.post('/api/accept', { token, password: 'another password' })).body.error!.message).toContain('has been used')
  const { me } = await admin.call<TeamStatus>('teamStatus')
  expect(me).toMatchObject({ admin: true, state: 'active' })
  people['admin'] = me
  for (const [visitor, name] of [[asha, 'Asha'], [ravi, 'Ravi']] as const) {
    const made = await admin.call<{ person: TeamPerson; token: string }>('invitePerson', name, `${name}@shop.in`, false)
    people[name] = made.person
    await visitor.post('/api/accept', { token: made.token, password: `${name} has a password` })
  }
  expect((await nobody.post('/api/sign-in', { email: 'asha@shop.in', password: 'wrong password' })).body.error!.message).toContain('not right')
  expect((await nobody.post('/api/sign-in', { email: 'who@shop.in', password: 'wrong password' })).body.error!.message).toContain('not right')
})

it('takes nothing from another site, and nothing that is not offered', async () => {
  expect((await admin.post('/api/request', { name: 'teamPeople', args: [], page: 'x' }, { origin: 'https://evil.example' })).status).toBe(403)
  expect((await fetch(`${at}/api/request`, { method: 'POST', headers: { cookie: admin.cookie, 'content-type': 'text/plain' }, body: '{}' })).status).toBe(403)
  for (const name of ['saveAi', 'toString', '__proto__', 'constructor', 'backup']) await expect(admin.call(name)).rejects.toMatchObject({ code: 'NOT_OFFERED' })
  for (const [name, ...args] of [['teamPeople'], ['invitePerson', 'x', 'x@y.z', true], ['teamConnections'], ['saveTeamConnection', SERVERS[0]!.profile, {}, []], ['changePerson', people['Asha']!.id, { admin: true }], ['testTeamConnection', SERVERS[0]!.profile, {}]] as [string, ...unknown[]][]) await expect(asha.call(name, ...args), name).rejects.toMatchObject({ code: 'NO_ACCESS' })
  for (const path of ['/../people.json', '/%2e%2e/people.json', '/..%2fpeople.json']) expect((await fetch(at + path)).status).not.toBe(200)
})

it('keeps passwords on the server, encrypted, and sends them nowhere else', async () => {
  for (const s of SERVERS) {
    expect(await admin.call('testTeamConnection', s.profile, { password: s.password })).toHaveProperty('version')
    const saved = await admin.call<TeamConnection>('saveTeamConnection', s.profile, { password: s.password }, [])
    expect(JSON.stringify(saved)).not.toContain(s.password)
  }
  await running.stop()
  for (const name of await readdir(folder)) if (name !== 'rows' && name !== 'own' && name !== 'pages') expect(await readFile(join(folder, name), 'utf8'), name).not.toMatch(/testpw|Test-pw-1|has a password/)
  await start()
  // The new place could be anyone's.
  const [first] = SERVERS
  await expect(admin.call('testTeamConnection', { ...first!.profile, host: 'localhost' }, {})).rejects.toMatchObject({ code: 'PASSWORD_AGAIN' })
  await expect(admin.call('saveTeamConnection', { ...first!.profile, port: 1 }, {}, [])).rejects.toMatchObject({ code: 'PASSWORD_AGAIN' })
  expect(await admin.call<ProfileSummary[]>('listProfiles')).toEqual([])
  await expect(admin.call('run', first!.profile.id, { tab: 't', script: 'SELECT 1', database: 'shop', maxRows: 1, manualCommit: false })).rejects.toMatchObject({ code: 'NO_ACCESS' })
})

describe.each(SERVERS.map((s, i) => ({ i, engine: s.profile.engine, id: s.profile.id, profile: s.profile, database: s.profile.database })))('a team on $engine', ({ i, engine, id, profile, database }) => {
  const schema = engine === 'postgres' ? 'public' : engine === 'mssql' ? 'dbo' : database
  const run = (who: Visitor, script: string): Promise<RunReport> => who.call('run', id, { tab: 't', script, database, maxRows: 100, manualCommit: false })
  const grant = (grants: TeamGrant[]): Promise<TeamConnection> => admin.call('saveTeamConnection', profile, {}, grants)
  const names = async (): Promise<unknown> => (await direct(i, `SELECT name FROM ${table} ORDER BY id`)).map((r) => r[0])

  it('lets a person only read, whatever they write', async () => {
    await grant([everyone('read')])
    const [seen] = await asha.call<ProfileSummary[]>('listProfiles')
    expect(seen).toMatchObject({ readOnly: true, host: '', user: '' })
    expect((await run(asha, `SELECT name FROM ${table} WHERE id = 1; SELECT 2`)).outcomes.map((o) => o.results[0]!.rows)).toEqual([[['Asha']], [['2']]])
    const page = await asha.call<BrowsePage>('browse', id, 't', engine === 'mysql' ? '' : database, { schema, table, filters: [], rawWhere: 'id < 3', sort: null, limit: 10, offset: 0 })
    expect(page.result.rows).toHaveLength(2)
    for (const sql of [`DELETE FROM ${table}`, `SELECT 1; UPDATE ${table} SET name = 'x'`, `DROP TABLE ${table}`, 'BEGIN', ...(engine === 'postgres' ? ['SELECT pg_terminate_backend(1)', 'SET default_transaction_read_only = off'] : []), ...(engine === 'mssql' ? [`SELECT 1 DELETE FROM ${table}`] : [])]) await expect(run(asha, sql), sql).rejects.toMatchObject({ code: 'READ_ONLY' })
    await expect(asha.call('browse', id, 't', engine === 'mysql' ? '' : database, { schema, table, filters: [], rawWhere: `1 = 1; DELETE FROM ${table}`, sort: null, limit: 10, offset: 0 })).rejects.toThrow()
    await expect(asha.call('askTeam', id, database, `DELETE FROM ${table}`, 'I want to')).rejects.toMatchObject({ code: 'READ_ONLY' })
    for (const [name, ...args] of [['applyChanges', id, 't', database, schema, table, []], ['applySchema', id, database, [`DROP TABLE ${table}`]], ['rehearse', id, database, `DELETE FROM ${table}`]] as [string, ...unknown[]][]) await expect(asha.call(name, ...args), name).rejects.toMatchObject({ code: 'READ_ONLY' })
    expect(await names()).toEqual(['Asha', 'Ravi', 'Meera'])
  })

  it('saves a change only when someone else says yes, and exactly as it was seen', async () => {
    await grant([everyone('read'), { person: people['Asha']!.id, access: 'ask', approves: true, hidden: NOTHING }, { person: people['Ravi']!.id, access: 'read', approves: true, hidden: NOTHING }])
    const sql = `UPDATE ${table} SET name = 'Asha R' WHERE id = 1`
    await expect(run(asha, sql)).rejects.toMatchObject({ code: 'NEEDS_APPROVAL' })
    await expect(asha.call('askTeam', id, database, sql, ' ')).rejects.toThrow('Say why')
    const asked = await asha.call<TeamRequest>('askTeam', id, database, sql, 'She has a new name')
    expect(asked).toMatchObject({ state: 'waiting', mine: true, mayAnswer: false })
    expect(asked.report!.tables[0]).toMatchObject({ changed: 1 })
    expect(await names()).toEqual(['Asha', 'Ravi', 'Meera'])
    // Not even someone who may say yes to others can say yes to their own.
    await expect(asha.call('answerTeam', asked.id, true, '')).rejects.toMatchObject({ code: 'NO_ACCESS' })
    await expect(admin.call('answerTeam', asked.id, true, '')).rejects.toMatchObject({ code: 'NO_ACCESS' })
    expect(await ravi.call<TeamStatus>('teamStatus')).toMatchObject({ waiting: 1 })

    // The data moves on while it waits, also through a restart.
    await direct(i, `UPDATE ${table} SET name = 'Asha K' WHERE id = 1`)
    await running.stop()
    await start()
    await expect(ravi.call('answerTeam', asked.id, true, '')).rejects.toMatchObject({ code: 'CHANGED_SINCE' })
    expect(await names()).toEqual(['Asha K', 'Ravi', 'Meera'])
    // Two clicks at once count as one.
    const both = await Promise.allSettled([ravi.call<TeamRequest>('answerTeam', asked.id, true, 'Fine'), ravi.call<TeamRequest>('answerTeam', asked.id, true, 'Fine')])
    expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await names()).toEqual(['Asha R', 'Ravi', 'Meera'])

    const [entry] = await ravi.call<TeamEntry[]>('teamRecord', '', true)
    expect(entry).toMatchObject({ personName: 'Asha', approvedBy: 'Ravi', reason: 'She has a new name', rows: 1, undo: 'possible' })
    expect(entry!.changed![0]!.rows).toHaveLength(1)
    await expect(asha.call('undoTeam', entry!.id)).resolves.toBe(1)
    expect(await names()).toEqual(['Asha K', 'Ravi', 'Meera'])
    await expect(ravi.call('undoTeam', entry!.id)).rejects.toThrow('no longer be undone')
    await direct(i, `UPDATE ${table} SET name = 'Asha' WHERE id = 1`)
  })

  it('declines, and runs a change of a table itself only after a yes', async () => {
    const no = await asha.call<TeamRequest>('askTeam', id, database, `DELETE FROM ${table} WHERE id = 2`, 'Clean up')
    expect(await ravi.call('answerTeam', no.id, false, 'He is still here')).toMatchObject({ state: 'declined', note: 'He is still here', byName: 'Ravi' })
    const ddl = await asha.call<TeamRequest>('askTeam', id, database, `ALTER TABLE ${table} ADD note varchar(10)`, 'For notes')
    expect(ddl.report).toBeNull()
    await expect(direct(i, `SELECT note FROM ${table}`)).rejects.toThrow()
    expect(await ravi.call('answerTeam', ddl.id, true, '')).toMatchObject({ state: 'saved' })
    expect(await direct(i, `SELECT note FROM ${table} WHERE id = 1`)).toEqual([[null]])
    const wrong = await asha.call<TeamRequest>('askTeam', id, database, `ALTER TABLE ${table} DROP COLUMN nothing_here`, 'Oops')
    expect(await ravi.call('answerTeam', wrong.id, true, '')).toMatchObject({ state: 'failed' })
    if (engine === 'mssql') expect((await asha.call<TeamRequest>('askTeam', id, database, `UPDATE ${table} SET name = 'x' WHERE id = 9 EXEC sp_who`, 'Two in one')).report).toBeNull()
  })

  it('keeps columns from a person in every answer', async () => {
    await grant([{ person: people['Asha']!.id, access: 'read', approves: false, hidden: { tables: [], columns: ['email'] } }, { person: people['Ravi']!.id, access: 'write', approves: false, hidden: NOTHING }])
    const place = engine === 'mysql' ? '' : database
    const page = await asha.call<BrowsePage>('browse', id, 't', place, { schema, table, filters: [], rawWhere: '', sort: null, limit: 10, offset: 0 })
    expect(JSON.stringify(page)).not.toContain('@shop.in')
    expect(JSON.stringify(await asha.call('table', id, place, schema, table))).not.toContain('email')
    expect(JSON.stringify(await asha.call('columns', id, place, schema))).not.toContain('"email"')
    for (const sql of [`SELECT email FROM ${table}`, `SELECT * FROM ${table}`, `SELECT id FROM ${table} WHERE email LIKE 'a%'`]) await expect(run(asha, sql), sql).rejects.toMatchObject({ code: 'PRIVATE' })
    await expect(asha.call('browse', id, 't', place, { schema, table, filters: [{ column: 'email', op: 'starts with', value: 'a' }], rawWhere: '', sort: null, limit: 10, offset: 0 })).rejects.toMatchObject({ code: 'PRIVATE' })
    await expect(asha.call('browse', id, 't', place, { schema, table, filters: [], rawWhere: "email LIKE 'a%'", sort: null, limit: 10, offset: 0 })).rejects.toMatchObject({ code: 'PRIVATE' })
    const { path } = await asha.call<{ path: string }>('export', id, place, { jobId: 'j', format: 'csv', source: { browse: { schema, table, filters: [], rawWhere: '', sort: null, limit: 1, offset: 0 } }, suggestedName: 'people' })
    expect((await fetch(`${at}/api/file/${path}`, { headers: { cookie: ravi.cookie } })).status).toBe(404)
    const file = await fetch(`${at}/api/file/${path}`, { headers: { cookie: asha.cookie } })
    const text = await file.text()
    expect(text).toContain('Meera')
    expect(text).not.toContain('@')
    expect((await fetch(`${at}/api/file/${path}`, { headers: { cookie: asha.cookie } })).status).toBe(404)
  })

  it('writes down what a person changes alone, and takes it back', async () => {
    const place = engine === 'mysql' ? '' : database
    await run(ravi, `UPDATE ${table} SET name = 'Someone' WHERE id = 3`)
    await ravi.call<SavedRows>('applyChanges', id, 't', place, schema, table, [{ type: 'update', key: { id: '2' }, set: { name: 'Ravi S' }, before: { name: 'Ravi' } }])
    expect(await names()).toEqual(['Asha', 'Ravi S', 'Someone'])
    const [edited, ran] = await admin.call<TeamEntry[]>('teamRecord', '', true)
    expect(edited!.sql).toContain('Edited one row')
    expect(ran!.sql).toContain('Someone')
    // An administrator sees that something was done, but not the rows of a connection that they may not use.
    expect(ran).not.toHaveProperty('changed')
    for (const e of [edited!, ran!]) await ravi.call('undoTeam', e.id)
    expect(await names()).toEqual(['Asha', 'Ravi', 'Meera'])
    // Others see nothing of it.
    expect((await asha.call<TeamEntry[]>('teamRecord', 'Someone', true))).toEqual([])
  })
})

describe.each(SERVERS.map((s, i) => ({ engine: s.profile.engine, i })))('forms on $engine', ({ engine, i }) => {
  const profile = SERVERS[i]!.profile
  const form = (change: Partial<TeamForm>): TeamForm => ({ id: '', name: 'Look up', about: '', connectionId: engine, engine, database: profile.database, sql: `SELECT name, email FROM ${table} WHERE name = :name`, fields: [], people: [people['Asha']!.id], approval: false, changes: false, ...change })
  const names = async (): Promise<unknown[]> => (await direct(i, `SELECT name FROM ${table} ORDER BY id`)).map((r) => r[0])
  const fill = (who: Visitor, id: string, values: object, reason = ''): Promise<TeamFormResult> => who.call('runForm', id, values, reason)
  beforeAll(async () => {
    const { savedSecrets: _saved, ...kept } = (await admin.call<TeamConnection[]>('teamConnections')).find((c) => c.profile.id === engine)!.profile
    await admin.call('saveTeamConnection', kept, {}, [{ ...everyone('read', { approves: true }), person: people['Ravi']!.id }])
  })

  it('lets someone without any right to the connection read exactly what the form reads', async () => {
    const { id, fields, changes } = await admin.call<TeamForm>('saveForm', form({}))
    expect(changes).toBe(false)
    expect(fields).toEqual([{ name: 'name', label: 'name', kind: 'text', choices: [], optional: false }])
    await expect(asha.call('run', engine, { tab: 't', script: 'SELECT 1', database: '', maxRows: 1, manualCommit: false })).rejects.toMatchObject({ code: 'NO_ACCESS' })
    expect((await asha.call<TeamForm[]>('teamForms'))).toMatchObject([{ id, sql: '', database: '', people: [] }])
    expect((await fill(asha, id, { name: 'Asha' })).set!.rows).toEqual([['Asha', 'asha@shop.in']])
    // What is typed stays a value.
    for (const name of ["x' OR '1'='1", "x\\' OR 1=1 -- ", "'; DROP TABLE x; --", ':name']) expect((await fill(asha, id, { name })).set!.rows).toEqual([])
    await expect(fill(asha, id, {})).rejects.toThrow('name: fill this in.')
    await expect(fill(asha, id, { name: { toString: 'x' } })).rejects.toThrow('name: fill this in.')
    await expect(fill(ravi, id, { name: 'Asha' })).rejects.toMatchObject({ code: 'NO_ACCESS' })
    await expect(asha.call('saveForm', form({}))).rejects.toThrow('Only an administrator')
    // The record of the person names the form, and does not show its query.
    const [entry] = await asha.call<TeamEntry[]>('teamRecord', '', false)
    expect(entry).toMatchObject({ sql: '-- Look up', form: 'Look up' })
    expect((await admin.call<TeamEntry[]>('teamRecord', 'Look up', false)).length + (await admin.call<TeamEntry[]>('teamRecord', table, false)).length).toBeGreaterThan(0)
    await admin.call('removeForm', id)
    await expect(fill(asha, id, { name: 'Asha' })).rejects.toMatchObject({ code: 'NO_ACCESS' })
  })

  it('shows a change first, and saves exactly that', async () => {
    const sql = `UPDATE ${table} SET name = :name WHERE id = :id`
    const fields = [{ name: 'name', label: 'New name', kind: 'choice' as const, choices: ['Mina', 'Mira'], optional: false }, { name: 'id', label: 'Number', kind: 'number' as const, choices: [], optional: false }]
    const one = await admin.call<TeamForm>('saveForm', form({ name: 'Rename', sql, fields }))
    expect(one.changes).toBe(true)
    await expect(fill(asha, one.id, { name: 'Other', id: '3' })).rejects.toThrow('New name: choose one of the list.')
    await expect(fill(asha, one.id, { name: 'Mina', id: '3 OR 1=1' })).rejects.toThrow('Number: enter a number.')
    const { report } = await fill(asha, one.id, { name: 'Mina', id: '3' })
    // Without a right to the table, only the first column and what changes are told.
    expect(report!.tables).toMatchObject([{ columns: ['id', 'name'], changed: 1, rows: [{ before: ['3', 'Meera'], after: ['3', 'Mina'] }] }])
    expect(await names()).toEqual(['Asha', 'Ravi', 'Meera'])
    await expect(asha.call('applyRehearsed', report!.token)).rejects.toThrow()
    await expect(ravi.call('applyForm', one.id, report!.token)).rejects.toMatchObject({ code: 'NO_ACCESS' })
    expect(await asha.call('applyForm', one.id, report!.token)).toMatchObject({ applied: true, tables: [{ columns: ['id', 'name'] }] })
    expect(await names()).toEqual(['Asha', 'Ravi', 'Mina'])
    // Ravi says yes to others here, and takes it back.
    const entry = (await ravi.call<TeamEntry[]>('teamRecord', '', true)).find((e) => e.form === 'Rename')!
    expect(entry).toMatchObject({ personName: 'Asha', undo: 'possible' })
    await ravi.call('undoTeam', entry.id)
    expect(await names()).toEqual(['Asha', 'Ravi', 'Meera'])
    // A form that was changed in the meantime does not save what the old one showed.
    const { report: old } = await fill(asha, one.id, { name: 'Mina', id: '3' })
    await admin.call('saveForm', { ...one, approval: true })
    await expect(asha.call('applyForm', one.id, old!.token)).rejects.toThrow('This form has changed')
    await admin.call('removeForm', one.id)
  })

  it('waits for a yes where the form says so', async () => {
    const one = await admin.call<TeamForm>('saveForm', form({ name: 'Remove', sql: `DELETE FROM ${table} WHERE id = :id`, fields: [{ name: 'id', label: 'Number', kind: 'number', choices: [], optional: false }], approval: true }))
    await expect(fill(asha, one.id, { id: '3' })).rejects.toThrow('Say why')
    const { request } = await fill(asha, one.id, { id: '3' }, 'Meera asked')
    expect(request).toMatchObject({ sql: '-- Remove', form: 'Remove', state: 'waiting', mine: true, report: { tables: [{ columns: ['id'], removed: 1 }] } })
    expect(request).not.toHaveProperty('formId')
    const seen = (await ravi.call<TeamRequest[]>('teamRequests')).find((r) => r.id === request!.id)!
    expect(seen).toMatchObject({ mayAnswer: true, form: 'Remove', reason: 'Meera asked' })
    expect(seen.sql).toContain('DELETE FROM')
    expect(await ravi.call('answerTeam', request!.id, true, '')).toMatchObject({ state: 'saved' })
    expect(await names()).toEqual(['Asha', 'Ravi'])
    const entry = (await ravi.call<TeamEntry[]>('teamRecord', '', true)).find((e) => e.form === 'Remove')!
    await ravi.call('undoTeam', entry.id)
    // Who loses the form can no longer get a yes for it.
    const { request: late } = await fill(asha, one.id, { id: '3' }, 'Again')
    await admin.call('saveForm', { ...one, people: [] })
    await expect(ravi.call('answerTeam', late!.id, true, '')).rejects.toThrow('may no longer change anything here')
    await ravi.call('answerTeam', late!.id, false, '')
    expect(await names()).toEqual(['Asha', 'Ravi', 'Meera'])
    await admin.call('removeForm', one.id)
  })

  it('takes only queries that can be shown before they are saved', async () => {
    for (const sql of [`DROP TABLE ${table}`, `ALTER TABLE ${table} ADD x int`, 'COMMIT', `UPDATE ${table} SET name = :name; COMMIT`]) await expect(admin.call('saveForm', form({ sql }))).rejects.toThrow('A form can read, or change rows')
    await expect(admin.call('saveForm', form({ sql: 'SELECT 1; SELECT 2' }))).rejects.toThrow('holds one query')
    await expect(admin.call('saveForm', form({ connectionId: 'other' }))).rejects.toThrow('connection is gone')
  })

  it('writes dates, yes or no and empty values as the database takes them', async () => {
    const yes = engine === 'postgres' ? 'CASE WHEN :yes THEN 1 ELSE 0 END' : 'CASE WHEN :yes = 1 THEN 1 ELSE 0 END'
    const one = await admin.call<TeamForm>('saveForm', form({ name: 'Kinds', sql: `SELECT id, ${yes} AS y, CASE WHEN CAST(:day AS date) = CAST('2024-02-29' AS date) THEN 1 ELSE 0 END AS d, COALESCE(:note, 'none') AS n FROM ${table} WHERE id = 1`, fields: [
      { name: 'yes', label: 'Yes', kind: 'yesno', choices: [], optional: false }, { name: 'day', label: 'Day', kind: 'date', choices: [], optional: false }, { name: 'note', label: 'Note', kind: 'text', choices: [], optional: true }] }))
    expect((await fill(asha, one.id, { yes: 'yes', day: '2024-02-29' })).set!.rows).toEqual([['1', '1', '1', 'none']])
    expect((await fill(asha, one.id, { yes: 'no', day: '2024-02-28', note: 'hello' })).set!.rows).toEqual([['1', '0', '0', 'hello']])
    await expect(fill(asha, one.id, { yes: 'yes', day: '2023-02-29' })).rejects.toThrow('Day: enter a date.')
    await admin.call('removeForm', one.id)
  })
})

describe('AI tools of a person', () => {
  const { profile } = SERVERS[0]!
  const id = profile.id
  const clients: Client[] = []
  const connect = async (token: string): Promise<Client> => {
    const client = new Client({ name: 'a-tool', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${at}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
    clients.push(client)
    return client
  }
  const use = async (client: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; failed: boolean; value: any }> => {
    const done = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean }
    const text = done.content[0]!.text
    let value: unknown = null
    try { value = JSON.parse(text) } catch { /* An error is plain text. */ }
    return { text, failed: done.isError === true, value }
  }
  const grant = (grants: TeamGrant[], ai: boolean): Promise<TeamConnection> => admin.call('saveTeamConnection', profile, {}, grants, ai)
  const names = async (): Promise<unknown[]> => (await direct(0, `SELECT name FROM ${table} ORDER BY id`)).map((r) => r[0])
  const later = async (check: (r: TeamRequest) => boolean, who: Visitor): Promise<TeamRequest> => {
    for (let i = 0; i < 100; i++) { const found = (await who.call<TeamRequest[]>('teamRequests')).find((r) => r.state === 'waiting' && check(r)); if (found) return found; await new Promise((r) => setTimeout(r, 50)) }
    throw new Error('No request came')
  }
  afterAll(async () => { for (const c of clients) await c.close() })

  it('needs a key, which ends with the person or when it is removed', async () => {
    for (const authorization of ['', 'Bearer nothing', `Bearer sl_${'x'.repeat(43)}`]) expect((await fetch(`${at}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization }, body: '{}' })).status).toBe(401)
    // A signed-in browser is not enough, so another site cannot use it.
    expect((await fetch(`${at}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: asha.cookie }, body: '{}' })).status).toBe(401)
    const { tool, token } = await asha.call<{ tool: TeamTool; token: string }>('makeTool', 'Short', false, [])
    expect(await readFile(join(folder, 'tools.json'), 'utf8')).not.toContain(token)
    expect(tool).not.toHaveProperty('digest')
    const client = await connect(token)
    const tools = (await client.listTools()).tools
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['run_query', 'list_forms', 'run_form']))
    // An AI tool decides from these four whether it may run a tool without asking.
    for (const t of tools) expect(Object.keys(t.annotations ?? {}), t.name).toEqual(expect.arrayContaining(['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']))
    expect((await client.listTools()).tools.map((t) => t.name)).not.toEqual(expect.arrayContaining(['execute_statement']))
    await ravi.call('removeTool', tool.id)
    expect(await asha.call('teamTools')).toHaveLength(1)
    await asha.call('removeTool', tool.id)
    await expect(client.listTools()).rejects.toThrow()
  })

  it('reads only where AI tools are allowed, and never more than the person', async () => {
    const hidden = { tables: [], columns: ['email'] }
    await grant([{ person: people['Asha']!.id, access: 'read', approves: false, hidden }], false)
    const { token } = await asha.call<{ token: string }>('makeTool', 'Reader', true, [])
    const client = await connect(token)
    expect((await use(client, 'list_connections', {})).value).toEqual([])
    expect((await use(client, 'run_query', { connection: profile.name, sql: 'SELECT 1' })).text).toContain('AI tools may not use it')
    await grant([{ person: people['Asha']!.id, access: 'read', approves: false, hidden }], true)
    expect((await use(client, 'list_connections', {})).value).toMatchObject([{ id, access: 'Reads only' }])
    expect((await use(client, 'run_query', { connection: profile.name, sql: `SELECT id, name FROM ${table} ORDER BY id` })).value.rows).toEqual([['1', 'Asha'], ['2', 'Ravi'], ['3', 'Meera']])
    for (const sql of [`SELECT email FROM ${table}`, `SELECT * FROM ${table}`, `DELETE FROM ${table}`]) expect((await use(client, 'run_query', { connection: id, sql })).failed, sql).toBe(true)
    for (const [name, args] of Object.entries({ describe_table: { table }, get_schema: {}, find_value: { value: 'asha@shop.in' } })) expect((await use(client, name, { connection: id, ...args })).text, name).not.toMatch(/"email"/)
    expect((await use(client, 'summarize_column', { connection: id, table, column: 'email' })).text).toContain('private')
    expect((await use(client, 'summarize_column', { connection: id, table, column: 'name' })).value).toMatchObject({ rows: 3 })
    expect((await use(client, 'explain_query', { connection: id, sql: `SELECT id FROM ${table}` })).value.steps.length).toBeGreaterThan(0)
    expect((await use(client, 'execute_statement', { connection: id, sql: `DELETE FROM ${table}`, reason: 'x' })).text).toContain('only read')
    const [entry] = await asha.call<TeamEntry[]>('teamRecord', 'SELECT id, name', false)
    expect(entry).toMatchObject({ personName: 'Asha', tool: 'Reader', ok: true, rows: 3 })
  })

  it('waits for the person themselves, or for someone else where that is the rule', async () => {
    await grant([{ person: people['Asha']!.id, access: 'write', approves: false, hidden: NOTHING }, { person: people['Ravi']!.id, access: 'read', approves: true, hidden: NOTHING }], true)
    const { token } = await asha.call<{ token: string }>('makeTool', 'Writer', true, [id])
    const client = await connect(token)
    const change = use(client, 'execute_statement', { connection: id, sql: `UPDATE ${table} SET name = 'Mina' WHERE id = 3`, reason: 'A new name' })
    const mine = await later((r) => r.tool === 'Writer', asha)
    expect(mine).toMatchObject({ mine: true, mayAnswer: true, reason: 'A new name', report: { tables: [{ changed: 1 }] } })
    expect(await names()).toEqual(['Asha', 'Ravi', 'Meera'])
    await asha.call('answerTeam', mine.id, true, '')
    expect((await change).value).toEqual([{ rows_changed: 1 }])
    expect(await names()).toEqual(['Asha', 'Ravi', 'Mina'])
    const entry = (await asha.call<TeamEntry[]>('teamRecord', 'Mina', true))[0]!
    expect(entry).toMatchObject({ tool: 'Writer', approvedBy: 'Asha', undo: 'possible' })
    await asha.call('undoTeam', entry.id)

    // Asha may only ask from now on, so her own yes is not enough for her tool.
    await grant([{ person: people['Asha']!.id, access: 'ask', approves: true, hidden: NOTHING }, { person: people['Ravi']!.id, access: 'read', approves: true, hidden: NOTHING }], true)
    const other = use(client, 'execute_together', { connection: id, statements: [`DELETE FROM ${table} WHERE id = 1`, `DELETE FROM ${table} WHERE id = 2`], reason: 'Clean up' })
    const asked = await later((r) => r.reason === 'Clean up', asha)
    expect(asked.mayAnswer).toBe(false)
    await expect(asha.call('answerTeam', asked.id, true, '')).rejects.toMatchObject({ code: 'NO_ACCESS' })
    await ravi.call('answerTeam', asked.id, false, 'Keep them')
    expect(await other).toMatchObject({ failed: true, text: expect.stringContaining('Ravi declined this. They wrote: Keep them') })
    expect(await names()).toEqual(['Asha', 'Ravi', 'Meera'])
    expect((await use(client, 'request_status', { request: asked.id })).text).toContain('declined')
    expect((await use(client, 'request_status', { request: 'other' })).text).toContain('no such request')
  })

  it('fills in forms, and never saves one without a yes', async () => {
    const fields = [{ name: 'id', label: 'Number', kind: 'number' as const, choices: [], optional: false }]
    const make = (name: string, sql: string): Promise<TeamForm> => admin.call('saveForm', { id: '', name, about: '', connectionId: id, engine: 'postgres', database: 'shop', sql, fields, people: [people['Asha']!.id], approval: false, changes: false })
    const [look, drop] = [await make('Who', `SELECT name FROM ${table} WHERE id = :id`), await make('Drop', `DELETE FROM ${table} WHERE id = :id`)]
    const { token } = await asha.call<{ token: string }>('makeTool', 'Forms', true, [])
    const client = await connect(token)
    expect((await use(client, 'list_forms', {})).value.forms.map((f: { name: string }) => f.name).sort()).toEqual(['Drop', 'Who'])
    expect((await use(client, 'run_form', { form: 'who', values: { id: '2' } })).value.rows).toEqual([['Ravi']])
    const change = use(client, 'run_form', { form: 'Drop', values: { id: '2' }, reason: 'Left' })
    const mine = await later((r) => r.form === 'Drop', asha)
    expect(mine.mayAnswer).toBe(true)
    await asha.call('answerTeam', mine.id, false, '')
    expect((await change).failed).toBe(true)
    expect(await names()).toEqual(['Asha', 'Ravi', 'Meera'])
    for (const f of [look, drop]) await admin.call('removeForm', f.id)
  })

  it('makes dashboards and notebooks for the team', async () => {
    const { token } = await asha.call<{ token: string }>('makeTool', 'Maker', false, [])
    const client = await connect(token)
    expect((await use(client, 'create_dashboard', { connection: id, name: 'People', cards: [{ title: 'How many', sql: `SELECT count(*) FROM ${table}` }] })).value).toEqual({ name: 'People', cards: [{ title: 'How many', shown_as: 'number' }] })
    expect((await use(client, 'create_notebook', { connection: id, name: 'Notes', markdown: '# Hi\n\n```sql\nSELECT 1\n```' })).value).toEqual({ name: 'Notes', queries: 1 })
    expect((await ravi.call<{ name: string }[]>('dashboards')).map((d) => d.name)).toContain('People')
    // Someone who may no longer come takes their tools with them.
    await admin.call('changePerson', people['Asha']!.id, { off: true })
    await expect(client.listTools()).rejects.toThrow()
    await admin.call('changePerson', people['Asha']!.id, { off: false })
    await asha.post('/api/sign-in', { email: 'asha@shop.in', password: 'Asha has a password' })
  })
})

it('locks out someone who may no longer come, and slows down who guesses', async () => {
  await admin.call('changePerson', people['Asha']!.id, { off: true })
  expect((await asha.post('/api/request', { name: 'teamStatus', args: [], page: 'x' })).status).toBe(401)
  await expect(admin.call('changePerson', people['admin']!.id, { off: true })).rejects.toThrow('at least one administrator')
  let last = ''
  for (let i = 0; i < 12; i++) last = (await nobody.post('/api/sign-in', { email: 'ravi@shop.in', password: `guess number ${i}` })).body.error!.message
  expect(last).toContain('too often')
})

it('gives an administrator who forgot the password a new link at the start', async () => {
  await running.stop()
  await start('Admin@localhost')
  const token = /for admin@localhost\. .*\n.*#invite=([\w-]+)/.exec(told)![1]!
  expect((await nobody.post('/api/accept', { token, password: 'another long password' })).body.ok).toBe(true)
  expect((await nobody.call<TeamStatus>('teamStatus')).me.admin).toBe(true)
})
