import { describe, expect, it } from 'vitest'
import { isMove, lock, unlock } from '../../src/main/moving'
import { joining, MOVE_KINDS, previewOf, readMove, type Here, type MoveContent } from '../../src/shared/moving'
import { readPlugins } from '../../src/shared/plugins'
import type { ConnectionProfile } from '../../src/shared/types'

const profile = (id: string, over: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id, name: id, engine: 'postgres', host: 'db.internal', port: 5432, user: 'asha', database: 'shop', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0, ...over,
})
const read = (raw: unknown): MoveContent => readMove(raw, { profile: (p) => { if (!(p as ConnectionProfile).host) throw new Error('no'); return p as ConnectionProfile }, secrets: (s) => s as object, plugins: readPlugins, settings: (s) => s as never })
const empty: Here = { profiles: [], queries: [], dashboards: [], notebooks: [], schedules: [], checks: [], words: [], plugins: [], places: [] }
const query = (id: string, connectionId: string | null, short?: string) => ({ id, name: id, sql: 'SELECT 1', connectionId, database: '', ...(short ? { short } : {}) })
const file = (over: object = {}): MoveContent => read({
  version: 1, at: 5, connections: [{ profile: profile('a'), secrets: { password: 'pw' } }, { profile: profile('b', { host: 'other' }), secrets: {} }],
  queries: [query('q1', 'a', 'top'), query('q2', null)],
  schedules: [{ ...query('s1', 'a'), connectionId: 'a', repeat: { minutes: 5 }, tell: 'rows', save: null, send: ['p1', 'gone'], on: true, since: 1, last: { at: 1 } }],
  checks: [{ connectionId: 'a', database: '', schema: 'public', table: 't', checks: [] }],
  places: [{ id: 'p1', name: 'Team', kind: 'slack' }],
  layouts: JSON.stringify([[JSON.stringify(['a', '', 'public', 't']), { order: ['x'] }]]), ...over,
})
const all = { connections: ['a', 'b'], kinds: [...MOVE_KINDS], settings: true }

describe('a file for another computer', () => {
  it('opens with its password only', async () => {
    const bytes = await lock({ hello: 'asha' }, 'a long password')
    expect(isMove(bytes)).toBe(true)
    expect(bytes.includes('asha')).toBe(false)
    expect(await unlock(bytes, 'a long password')).toEqual({ hello: 'asha' })
    await expect(unlock(bytes, 'a wrong password')).rejects.toThrow('The password is wrong, or the file is damaged.')
    const changed = Buffer.from(bytes)
    changed[changed.length - 1]! ^= 1
    await expect(unlock(changed, 'a long password')).rejects.toThrow('damaged')
    await expect(unlock(Buffer.from('{}'), 'x')).rejects.toThrow('not a file that Storelight made')
    await expect(unlock(Buffer.from('STORELIGHT MOVE 2\n'), 'x')).rejects.toThrow('newer version')
    await expect(lock({}, 'short')).rejects.toThrow('at least 10')
  })
  it('leaves out what has not the right form', () => {
    const c = read({ version: 1, connections: [{ profile: {} }, null, 3], queries: [{ id: 1 }, query('q', null)], dashboards: 'x', notebooks: [{ id: 'n', name: 'n' }] })
    expect([c.connections.length, c.queries.length, c.dashboards.length, c.notebooks.length, c.settings]).toEqual([0, 1, 0, 0, null])
    expect(() => read({ version: 2 })).toThrow('newer version')
    expect(() => read({})).toThrow()
  })
  it('adds everything where there is nothing', () => {
    const j = joining(file(), empty, all)
    expect(j.connections.map((c) => [c.profile.id, c.secrets])).toEqual([['a', { password: 'pw' }], ['b', {}]])
    expect(j.queries[0]).toMatchObject({ connectionId: 'a', short: 'top' })
    // Two computers would run it otherwise.
    expect(j.schedules[0]).toMatchObject({ on: false, send: ['p1'] })
    expect(j.schedules[0]).not.toHaveProperty('last')
  })
  it('adds nothing twice, and points to the connection that is here', () => {
    const here: Here = { ...empty, profiles: [profile('mine')], queries: [query('q2', null), query('q9', null, 'TOP')] }
    const j = joining(file(), here, all)
    expect(j.connections.map((c) => c.profile.id)).toEqual(['b'])
    expect(j.queries).toEqual([query('q1', 'mine')])
    expect([j.schedules[0]!.connectionId, j.checks[0]!.connectionId]).toEqual(['mine', 'mine'])
    expect(JSON.parse(JSON.parse(j.layouts)[0][0])[0]).toBe('mine')
    const p = previewOf(file(), here)
    expect(p.connections.map((c) => [c.known, c.password])).toEqual([[true, true], [false, false]])
    expect([p.fresh.queries, p.counts.queries]).toEqual([1, 2])
  })
  it('leaves behind what belongs to a connection that is not taken', () => {
    const j = joining(file(), empty, { connections: ['b'], kinds: ['queries', 'schedules', 'checks'], settings: false })
    expect([j.queries.length, j.schedules.length, j.checks.length, j.places.length]).toEqual([2, 0, 0, 0])
  })
})
