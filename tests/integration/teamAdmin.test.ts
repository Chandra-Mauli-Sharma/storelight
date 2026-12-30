import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { browserOf, startServer } from '../../src/server/index'
import type { TeamAction, TeamConnection, TeamForm, TeamGrant, TeamKey, TeamPerson, TeamReach, TeamStatus, TeamTool, TeamVisit } from '../../src/shared/team'
import type { ConnectionProfile } from '../../src/shared/types'

const PASSWORD = 'a long password'
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const NOTHING = { tables: [], columns: [] }
// Nothing listens there. Who may use it is decided before anyone connects.
const profile = (id: string, name: string): ConnectionProfile => ({
  id, name, engine: 'mysql', host: '127.0.0.1', port: 1, user: 'root', database: 'shop', environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
  ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 1000, statementTimeoutMs: 1000,
})
const grant = (person: string, access: TeamGrant['access'], more: Partial<TeamGrant> = {}): TeamGrant => ({ person, access, approves: false, hidden: NOTHING, ...more })

let folder: string
let running: Awaited<ReturnType<typeof startServer>>
let at: string
let told = ''
const start = async (reset = ''): Promise<void> => {
  told = ''
  running = await startServer({ folder, host: '127.0.0.1', port: 0, url: '', key: '', pages: join(folder, 'pages'), version: '1', reset, tell: (t) => { told += `${t}\n` } })
  at = `http://127.0.0.1:${running.port}`
}
class Visitor {
  cookie = ''
  async post(path: string, body: unknown): Promise<{ status: number; ok: boolean; value?: unknown; error?: { message: string; code?: string } }> {
    const r = await fetch(at + path, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': CHROME, cookie: this.cookie }, body: JSON.stringify(body) })
    const set = r.headers.get('set-cookie')
    if (set) this.cookie = set.split(';')[0]!
    return { status: r.status, ...await r.json() as { ok: boolean } }
  }
  async call<T>(name: string, ...args: unknown[]): Promise<T> {
    const r = await this.post('/api/request', { name, args, page: 'p' })
    if (!r.ok) throw Object.assign(new Error(r.error!.message), { code: r.error!.code })
    return r.value as T
  }
  async signIn(email: string): Promise<this> { expect((await this.post('/api/sign-in', { email, password: PASSWORD })).ok).toBe(true); return this }
}
const admin = new Visitor()
const asha = new Visitor()
let id: string
const forms = (token: string): Promise<number> => fetch(`${at}/v1/forms`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.status)
const actions = (search = ''): Promise<TeamAction[]> => admin.call('teamActions', search)
const kinds = async (search = ''): Promise<string[]> => (await actions(search)).map((a) => a.kind)
const form = (change: Partial<TeamForm>): TeamForm => ({ id: '', name: 'Look up', about: '', connectionId: 'shop', engine: 'mysql', database: 'shop', sql: 'SELECT 1', fields: [], people: [], approval: false, changes: false, ...change })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'storelight-admin-'))
  await mkdir(join(folder, 'pages'))
  await writeFile(join(folder, 'pages', 'index.html'), 'the page')
  await start()
  await admin.post('/api/accept', { token: /#invite=([\w-]+)/.exec(told)![1]!, password: PASSWORD })
  const { person, token } = await admin.call<{ person: TeamPerson; token: string }>('invitePerson', 'Asha', 'asha@shop.in', false)
  id = person.id
  expect((await asha.post('/api/accept', { token, password: PASSWORD })).ok).toBe(true)
})
afterAll(async () => { await running?.stop(); await rm(folder, { recursive: true, force: true }) })

it('refuses everyone who is not an administrator, at the server', async () => {
  const [visit] = await admin.call<TeamVisit[]>('allVisits')
  for (const [name, ...args] of [['teamPeople'], ['invitePerson', 'X', 'x@shop.in', true], ['renewInvite', id], ['changePerson', id, { admin: true }], ['removePerson', id], ['teamConnections'], ['removeTeamConnection', 'shop'], ['testTeamConnection', profile('x', 'X'), {}], ['saveTeamConnection', profile('x', 'X'), {}, []], ['saveForm', form({})], ['removeForm', 'x'],
    ['personReach', id], ['setReach', id, 'shop', 'write'], ['leaveForm', id, 'x'], ['clearReach', id], ['allTools'], ['endTool', 'x'], ['allVisits'], ['endVisit', visit!.id], ['endVisits', id], ['teamActions', '']] as [string, ...unknown[]][]) {
    await expect(asha.call(name, ...args), name).rejects.toMatchObject({ code: 'NO_ACCESS', message: 'Only an administrator can do this.' })
  }
  expect((await new Visitor().post('/api/request', { name: 'allVisits', args: [], page: 'p' })).status).toBe(401)
})

it('shows what a person can reach, by name or like everyone, and changes it in one place', async () => {
  await admin.call('saveTeamConnection', profile('shop', 'Shop'), { password: 'testpw' }, [grant('*', 'read', { hidden: { tables: [], columns: ['email'] } })])
  await admin.call('saveTeamConnection', profile('books', 'Books'), { password: 'testpw' }, [grant(id, 'write', { approves: true })])
  const reach = await admin.call<TeamReach>('personReach', id)
  expect(reach.connections).toMatchObject([{ id: 'books', access: 'write', own: 'write', everyone: null, approves: true, hides: false }, { id: 'shop', access: 'read', own: null, everyone: 'read', hides: true }])
  expect(JSON.stringify(reach)).not.toContain('testpw')

  // More access for one person does not show them what is hidden from everyone.
  expect((await admin.call<TeamReach>('setReach', id, 'shop', 'ask')).connections[1]).toMatchObject({ access: 'ask', own: 'ask', hides: true })
  // One person can be kept out where everyone else comes in.
  expect((await admin.call<TeamReach>('setReach', id, 'shop', 'none')).connections[1]).toMatchObject({ access: null, own: 'none', everyone: 'read' })
  expect(Object.keys((await asha.call<TeamStatus>('teamStatus')).access)).toEqual(['books'])
  await expect(asha.call('connect', 'shop')).rejects.toMatchObject({ code: 'NO_ACCESS' })
  await expect(asha.call('askTeam', 'shop', '', 'DELETE FROM a', 'x')).rejects.toMatchObject({ code: 'NO_ACCESS' })
  expect((await admin.call<TeamReach>('setReach', id, 'shop', null)).connections[1]).toMatchObject({ access: 'read', own: null })
  expect((await admin.call<TeamReach>('setReach', id, 'books', null)).connections[0]).toMatchObject({ access: null, own: null })
  await expect(admin.call('setReach', id, 'shop', 'all')).rejects.toThrow('Say what each person may do')
  await expect(admin.call('setReach', 'nobody', 'shop', 'read')).rejects.toThrow('This person is gone')
  // Everyone cannot be kept out as a person can.
  await expect(admin.call('saveTeamConnection', profile('books', 'Books'), {}, [grant('*', 'none')])).rejects.toThrow('Say what each person may do')
  const kept = (await admin.call<TeamConnection[]>('teamConnections')).find((c) => c.profile.id === 'shop')!
  expect(kept.profile.savedSecrets).toEqual(['password'])

  const [last] = await actions('Books')
  expect(last).toMatchObject({ kind: 'access', personName: 'Administrator', about: 'Asha', more: 'Books', before: { access: 'write', approves: true }, after: null })
})

it('does not show what is hidden from everyone to someone who was kept out and comes back', async () => {
  const hidden = { tables: [], columns: ['email'] }
  // As the dialog of a connection saves it: kept out, with nothing hidden by name.
  await admin.call('saveTeamConnection', profile('shop', 'Shop'), {}, [grant('*', 'read', { hidden }), grant(id, 'none')])
  expect((await admin.call<TeamReach>('setReach', id, 'shop', 'read')).connections[1]).toMatchObject({ access: 'read', own: 'read', hides: true, approves: false })
  const own = async (): Promise<TeamGrant | undefined> => (await admin.call<TeamConnection[]>('teamConnections')).find((c) => c.profile.id === 'shop')!.grants.find((g) => g.person === id)
  expect(await own()).toEqual(grant(id, 'read', { hidden }))
  await expect(asha.call('run', 'shop', { tab: 't', script: 'SELECT email FROM customers', database: 'shop', maxRows: 1, manualCommit: false })).rejects.toMatchObject({ code: 'PRIVATE' })
  // What was hidden from this person by name stays so through the same steps.
  await admin.call('saveTeamConnection', profile('shop', 'Shop'), {}, [grant('*', 'read', { hidden }), grant(id, 'read', { hidden: { tables: [], columns: ['phone'] } })])
  await admin.call('setReach', id, 'shop', 'none')
  await admin.call('setReach', id, 'shop', 'write')
  expect(await own()).toEqual(grant(id, 'write', { hidden: { tables: [], columns: ['phone'] } }))
  await admin.call('setReach', id, 'shop', null)
})

it('ends one key of anyone, at once', async () => {
  const one = await asha.call<{ tool: TeamTool; token: string }>('makeTool', 'Claude Code', false, [])
  const two = await asha.call<{ tool: TeamTool; token: string }>('makeTool', 'A script', false, [])
  expect(await forms(one.token)).toBe(200)
  const all = await admin.call<TeamKey[]>('allTools')
  expect(all).toHaveLength(2)
  expect(all[0]).toMatchObject({ personName: 'Asha', works: true })
  expect(JSON.stringify(all)).not.toMatch(/digest|sl_/)
  await admin.call('endTool', one.tool.id)
  expect([await forms(one.token), await forms(two.token)]).toEqual([401, 200])
  await expect(admin.call('endTool', one.tool.id)).rejects.toThrow('ended already')
  expect((await actions('Claude Code'))[0]).toMatchObject({ kind: 'key-removed', personName: 'Administrator', more: 'Asha' })
})

it('ends one sign-in or all of a person, and tells the open page', async () => {
  const phone = await new Visitor().signIn('asha@shop.in')
  const all = await admin.call<TeamVisit[]>('allVisits')
  expect(all).toHaveLength(3)
  expect(all.filter((v) => v.here)).toMatchObject([{ personName: 'Administrator' }])
  expect(all[0]).toMatchObject({ browser: 'Chrome on macOS', address: '127.0.0.1', company: false })
  const kept = JSON.parse(await readFile(join(folder, 'visits.json'), 'utf8')) as { digest: string }[]
  for (const { digest } of kept) expect(JSON.stringify(all)).not.toContain(digest)

  const page = await fetch(`${at}/api/events`, { headers: { cookie: phone.cookie } })
  const newest = all.filter((v) => v.personName === 'Asha').sort((a, b) => b.from - a.from)[0]!
  await admin.call('endVisit', newest.id)
  // The stream ends by itself, so this does not wait forever.
  expect(await page.text()).toContain('data: changed')
  expect((await phone.post('/api/request', { name: 'teamStatus', args: [], page: 'p' })).status).toBe(401)
  await asha.call('teamStatus')
  await phone.signIn('asha@shop.in')
  await admin.call('endVisits', id)
  for (const who of [asha, phone]) expect((await who.post('/api/request', { name: 'teamStatus', args: [], page: 'p' })).status).toBe(401)
  await admin.call('teamStatus')
  await expect(admin.call('endVisit', newest.id)).rejects.toThrow('ended already')
  expect((await kinds('Asha')).slice(0, 2)).toEqual(['signed-out-all', 'signed-out'])
})

it('takes everything away from one person, and nothing from others', async () => {
  await asha.signIn('asha@shop.in')
  const { token } = await asha.call<{ token: string }>('makeTool', 'Cursor', true, [])
  const own = await admin.call<TeamForm>('saveForm', form({ people: [id] }))
  await admin.call('saveForm', form({ name: 'For all', people: ['*'] }))
  await admin.call('setReach', id, 'books', 'write')
  const before = await admin.call<TeamReach>('personReach', id)
  expect(before.forms.map((f) => [f.name, f.everyone])).toEqual([['For all', true], ['Look up', false]])
  const after = await admin.call<TeamReach>('clearReach', id)
  expect(after).toMatchObject({ keys: [], visits: [], forms: [{ name: 'For all' }] })
  expect(after.connections.map((c) => [c.id, c.access, c.own])).toEqual([['books', null, null], ['shop', null, 'none']])
  expect(await forms(token)).toBe(401)
  expect((await asha.post('/api/request', { name: 'teamStatus', args: [], page: 'p' })).status).toBe(401)
  await asha.signIn('asha@shop.in')
  expect(await asha.call('listProfiles')).toEqual([])
  await expect(asha.call('runForm', own.id, {}, '')).rejects.toMatchObject({ code: 'NO_ACCESS' })
  expect((await admin.call<TeamConnection[]>('teamConnections')).find((c) => c.profile.id === 'shop')!.grants).toContainEqual(grant('*', 'read', { hidden: { tables: [], columns: ['email'] } }))
  const me = (await admin.call<TeamStatus>('teamStatus')).me.id
  await expect(admin.call('clearReach', me)).rejects.toThrow('from yourself')
})

it('writes down who did what to the team, without any secret, also through a restart', async () => {
  await admin.call('changePerson', id, { name: 'Asha R', admin: true })
  await admin.call('changePerson', id, { admin: false, off: true })
  await admin.call('changePerson', id, { off: false })
  // Nothing changed, so nothing is told.
  await admin.call('changePerson', id, { off: false })
  const link = await admin.call<string>('renewInvite', id)
  await admin.call('saveTeamConnection', { ...profile('books', 'Books'), port: 2 }, { password: 'other-secret' }, [], true)
  expect((await kinds()).slice(0, 8)).toEqual(['ai-on', 'connection-changed', 'link', 'on', 'off', 'not-admin', 'admin', 'renamed'])
  expect((await actions('Books')).find((a) => a.kind === 'connection-changed')!.fields).toEqual(['port', 'password'])
  await admin.call('removePerson', id)
  expect(await admin.call('allTools')).toEqual([])
  const all = await actions()
  expect(all[0]).toMatchObject({ kind: 'removed', about: 'Asha R', more: 'asha@shop.in' })
  await running.stop()
  await start('admin@localhost')
  const [reset, ...rest] = await actions()
  expect(reset).toMatchObject({ kind: 'link', person: '', about: 'Administrator' })
  expect(rest).toEqual(all)
  const text = await readFile(join(folder, 'actions.jsonl'), 'utf8')
  for (const secret of ['testpw', 'other-secret', PASSWORD, link, 'sl_']) expect(text).not.toContain(secret)
})

it('names a browser without keeping all that it says', () => {
  expect(browserOf(CHROME)).toBe('Chrome on macOS')
  expect(browserOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0')).toBe('Edge on Windows')
  expect(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1 Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iPhone')
  expect(browserOf('curl/8')).toBe('')
})
