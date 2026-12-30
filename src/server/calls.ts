import { readPlugins, withPlugin, type Plugin } from '../shared/plugins'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { checkUp } from '../core/checkup'
import { readDefinitions } from '../core/definitions'
import type { StreamSink } from '../core/driver'
import { readCodeTables } from '../core/codeTables'
import { readReplication } from '../core/replication'
import { DbError, toErrorInfo } from '../core/errors'
import { Rehearsals } from '../core/rehearse'
import type { Workspace, RowsBack } from '../core/workspace'
import { writeExport } from '../main/exportFile'
import { JsonFile } from '../main/store'
import { DEFAULT_SETTINGS, parseSettings } from '../main/validate'
import type { Requests } from '../shared/api'
import { CARD_ROWS, MAX_CARDS, type Dashboard } from '../shared/dashboard'
import { extensionOf } from '../shared/export'
import { MAX_CELLS, type Notebook } from '../shared/notebook'
import { detailWithoutHidden, isHiddenColumn, isHiddenTable, withoutHidden } from '../shared/privacy'
import { browseSql } from '../shared/rows'
import { judge, qualified, splitStatements } from '../shared/sql'
import { EVERYONE, type TeamCalls, type TeamForm, type TeamPerson, type TeamReach } from '../shared/team'
import { hasSchemas, isRelational, type BrowseRequest, type HistoryEntry, type ProfileSummary, type ResultSet, type SavedQuery, type SavedTab, type Settings, type TableDetail } from '../shared/types'
import type { Actions } from './actions'
import type { Forms } from './forms'
import type { Right, Team } from './team'
import type { Tools } from './tools'
import { newToken } from './vault'

type Async<T> = T | Promise<T>
type All = Requests & TeamCalls
type Calls = { [K in keyof All]?: (...args: Parameters<All[K]>) => Async<ReturnType<All[K]>> }
export type CallName = keyof All

const DAY = 24 * 3_600_000
const MOST_ROWS = 20_000
const MOST_TABS = 50
const list = <T>(raw: unknown): T[] => { if (!Array.isArray(raw)) throw new Error('Expected a list'); return raw as T[] }
type Owned<T> = T & { owner: string }

/** What the whole team keeps together: queries, dashboards and notebooks. */
class Shelf<T extends { id: string; name: string }> {
  private readonly file: JsonFile<Owned<T>[]>
  constructor(path: string, private readonly visible: (person: TeamPerson, item: T) => boolean) { this.file = new JsonFile(path, [], list<Owned<T>>) }
  all(person: TeamPerson): T[] {
    return this.file.get().filter((i) => this.visible(person, i)).map(({ owner: _owner, ...i }) => i as unknown as T).sort((a, b) => a.name.localeCompare(b.name))
  }
  async put(person: TeamPerson, item: T): Promise<void> {
    if (typeof item?.id !== 'string' || typeof item.name !== 'string' || !item.name.trim()) throw new DbError('Enter a name.')
    if (JSON.stringify(item).length > 1_000_000) throw new DbError('This is too large to keep.')
    const before = this.file.get().find((i) => i.id === item.id)
    if ((before && !this.visible(person, before)) || !this.visible(person, item)) throw new DbError('This uses a connection that you may not use.', { code: 'NO_ACCESS' })
    const next = { ...item, name: item.name.trim().slice(0, 200), owner: before?.owner ?? person.id }
    await this.file.set([...this.file.get().filter((i) => i.id !== item.id), next])
  }
  async drop(person: TeamPerson, id: string): Promise<void> {
    const before = this.file.get().find((i) => i.id === id)
    if (!before) return
    if (before.owner !== person.id && !person.admin) throw new DbError('Only the person who made this, or an administrator, can remove it.', { code: 'NO_ACCESS' })
    await this.file.set(this.file.get().filter((i) => i.id !== id))
  }
  settled(): Promise<void> { return this.file.settled() }
}

/** Everything that a page of a team may ask the server for. What is not here cannot be asked. */
export class Server {
  private readonly queries: Shelf<ReturnType<Requests['savedQueries']>[number]>
  private readonly boards: Shelf<ReturnType<Requests['dashboards']>[number]>
  private readonly books: Shelf<ReturnType<Requests['notebooks']>[number]>
  private readonly own = new Map<string, JsonFile<{ settings: Settings; tabs: SavedTab[] }>>()
  private readonly plugins = new Map<string, JsonFile<Plugin[]>>()
  private readonly rehearsals = new Map<string, Rehearsals<Workspace>>()
  /** A connection of each person for looking over tables is told apart from the one for changes. */
  private readonly looked = new Map<string, number>()
  /** Files that wait to be fetched, each once. */
  private readonly files = new Map<string, { person: string; path: string; name: string; until: number }>()

  constructor(private readonly folder: string, readonly team: Team, private readonly forms: Forms, private readonly tools: Tools, private readonly actions: Actions, private readonly version: string, private readonly company: { name: string; only: boolean } | null = null) {
    const may = (person: TeamPerson, id: string | null): boolean => { if (!id) return true; try { team.right(person, id); return true } catch { return false } }
    this.queries = new Shelf(join(folder, 'queries.json'), (p, q) => may(p, q.connectionId))
    this.boards = new Shelf(join(folder, 'dashboards.json'), (p, d) => (d.cards ?? []).every((c) => may(p, c.connectionId)))
    this.books = new Shelf(join(folder, 'notebooks.json'), (p, n) => may(p, n.connectionId))
  }

  /** Each person has plugins of their own. They run in the page of that person, and never here. */
  private pluginsOf(person: TeamPerson): JsonFile<Plugin[]> {
    const known = this.plugins.get(person.id)
    if (known) return known
    const made = new JsonFile<Plugin[]>(join(this.folder, 'own', `${person.id}.plugins.json`), [], readPlugins)
    this.plugins.set(person.id, made)
    return made
  }
  private mine(person: TeamPerson): JsonFile<{ settings: Settings; tabs: SavedTab[] }> {
    const known = this.own.get(person.id)
    if (known) return known
    const made = new JsonFile(join(this.folder, 'own', `${person.id}.json`), { settings: { ...DEFAULT_SETTINGS, checkUpdates: false, personalKey: crypto.randomUUID() }, tabs: [] as SavedTab[] }, (raw) => {
      const r = raw as { settings: unknown; tabs: unknown }
      return { settings: parseSettings(r.settings), tabs: list<SavedTab>(r.tabs) }
    })
    this.own.set(person.id, made)
    return made
  }

  keepDashboard(person: TeamPerson, d: Dashboard): Promise<void> {
    if (list(d?.cards).length > MAX_CARDS) throw new DbError(`A dashboard holds up to ${MAX_CARDS} cards.`)
    return this.boards.put(person, d)
  }
  keepNotebook(person: TeamPerson, n: Notebook): Promise<void> {
    if (list(n?.cells).length > MAX_CELLS) throw new DbError(`A notebook holds up to ${MAX_CELLS} cells.`)
    return this.books.put(person, n)
  }
  savedQueries(person: TeamPerson): SavedQuery[] { return this.queries.all(person) }

  /** Gives a finished export to the person who made it, once. */
  file(person: TeamPerson, token: string): { path: string; name: string } | null {
    const found = this.files.get(token)
    if (!found || found.person !== person.id || found.until < Date.now()) return null
    this.files.delete(token)
    return found
  }

  /** What only an administrator may ask, and what is written down of it. */
  private adminCalls(person: TeamPerson, token: string): Calls {
    const { team, forms, tools, actions } = this
    const { people } = team
    const nameOf = (id: string): string | undefined => people.get(id)?.name
    const someone = (id: string): TeamPerson => { const found = people.get(String(id)); if (!found) throw new DbError('This person is gone.'); return found }
    const reach = (id: string): TeamReach => {
      const who = someone(id)
      return {
        person: who, connections: team.reach(who),
        forms: forms.given(who.id).map((f) => ({ id: f.id, name: f.name, connectionName: team.nameOf(f.connectionId), changes: f.changes, everyone: f.people.includes(EVERYONE) })),
        keys: tools.everyones().filter((t) => t.person === who.id), visits: people.signIns(token).filter((v) => v.person === who.id),
      }
    }
    const regrant = async (id: string, connection: string, access: Parameters<TeamCalls['setReach']>[2]): Promise<void> => {
      const { name, before, after } = await team.regrant(id, connection, access)
      await actions.noteGrants(person, name, before, after, nameOf)
    }
    const leave = async (who: TeamPerson, form: string): Promise<void> => {
      const left = await forms.leave(who.id, form)
      if (left) await actions.note(person, { kind: 'form-taken', about: who.name, more: left.name })
    }
    const endKey = async (id: string): Promise<void> => {
      const key = tools.everyones().find((t) => t.id === id)
      if (!key) throw new DbError('This key has ended already.')
      await tools.end((t) => t.id === id)
      await actions.note(person, { kind: 'key-removed', about: key.name, more: key.personName })
    }
    const signOut = async (who: TeamPerson): Promise<void> => {
      await people.signOutAll(who.id)
      await actions.note(person, { kind: 'signed-out-all', about: who.name })
    }
    const calls: Calls = {
      teamPeople: () => people.all(),
      invitePerson: async (name, email, asAdmin) => {
        const made = await people.invite(name, email, asAdmin)
        await actions.note(person, { kind: 'invited', about: made.person.name, more: made.person.email })
        if (made.person.admin) await actions.note(person, { kind: 'admin', about: made.person.name })
        return made
      },
      renewInvite: async (id) => {
        const link = await people.renew(id)
        await actions.note(person, { kind: 'link', about: someone(id).name })
        return link
      },
      changePerson: async (id, change) => {
        const was = someone(id)
        const next = await people.change(id, change)
        if (next.state === 'off') team.forgetPerson(id)
        if (next.name !== was.name) await actions.note(person, { kind: 'renamed', about: next.name, more: was.name })
        if (next.admin !== was.admin) await actions.note(person, { kind: next.admin ? 'admin' : 'not-admin', about: next.name })
        if ((next.state === 'off') !== (was.state === 'off')) await actions.note(person, { kind: next.state === 'off' ? 'off' : 'on', about: next.name })
        team.changed()
        return next
      },
      removePerson: async (id) => {
        const was = someone(id)
        await people.remove(id)
        await tools.end((t) => t.person === id)
        team.forgetPerson(id)
        await actions.note(person, { kind: 'removed', about: was.name, more: was.email })
        team.changed()
      },
      saveForm: async (form) => {
        const was = forms.one(String(form?.id))
        const next = await forms.save(form)
        const parts: [string, (f: TeamForm) => unknown][] = [['name', (f) => f.name], ['about', (f) => f.about], ['connection', (f) => [f.connectionId, f.database]], ['query', (f) => f.sql], ['values', (f) => f.fields], ['approval', (f) => f.approval]]
        const fields = was ? parts.flatMap(([part, of]) => (JSON.stringify(of(was)) === JSON.stringify(of(next)) ? [] : [part])) : []
        if (!was || fields.length) await actions.note(person, { kind: was ? 'form-changed' : 'form-added', about: next.name, ...(was ? { fields } : {}) })
        for (const id of new Set([...(was?.people ?? []), ...next.people])) {
          const [had, has] = [was?.people.includes(id) === true, next.people.includes(id)]
          const about = id === EVERYONE ? EVERYONE : nameOf(id)
          if (had !== has && about !== undefined) await actions.note(person, { kind: has ? 'form-given' : 'form-taken', about, more: next.name })
        }
        return next
      },
      removeForm: async (id) => {
        const was = forms.one(String(id))
        await forms.remove(id)
        if (was) await actions.note(person, { kind: 'form-removed', about: was.name })
      },
      teamConnections: () => team.all(),
      saveTeamConnection: async (profile, secrets, grants, ai) => {
        const was = team.all().find((c) => c.profile.id === profile?.id)
        const next = await team.save(profile, secrets, grants, ai)
        const { name } = next.profile
        if (was) {
          const [before, after] = [was, next].map(({ profile: { savedSecrets: _saved, ...p } }) => p as Record<string, unknown>)
          const fields = [...new Set([...Object.keys(before!), ...Object.keys(after!)])].filter((k) => JSON.stringify(before![k]) !== JSON.stringify(after![k]))
          if (Object.keys(secrets ?? {}).length) fields.push('password')
          if (fields.length) await actions.note(person, { kind: 'connection-changed', about: name, fields })
        } else await actions.note(person, { kind: 'connection-added', about: name })
        if ((was?.ai ?? false) !== next.ai) await actions.note(person, { kind: next.ai ? 'ai-on' : 'ai-off', about: name })
        await actions.noteGrants(person, name, was?.grants ?? [], next.grants, nameOf)
        return next
      },
      removeTeamConnection: async (id) => {
        const name = team.nameOf(id)
        await team.remove(id)
        await actions.note(person, { kind: 'connection-removed', about: name })
      },
      testTeamConnection: (profile, secrets) => team.test(profile, secrets),

      personReach: reach,
      setReach: async (id, connection, access) => { await regrant(someone(id).id, connection, access); return reach(id) },
      leaveForm: async (id, form) => { await leave(someone(id), form); return reach(id) },
      clearReach: async (id) => {
        const who = someone(id)
        if (who.id === person.id) throw new DbError('You cannot take everything away from yourself.')
        const has = reach(id)
        // The ways in are closed first.
        await signOut(who)
        for (const key of has.keys) await endKey(key.id)
        // Someone who gets what everyone gets has to be kept out by name.
        for (const c of has.connections) if (c.access || c.own) { const next = c.everyone ? 'none' : null; if (next !== c.own) await regrant(who.id, c.id, next) }
        for (const f of has.forms) await leave(who, f.id)
        return reach(id)
      },
      allTools: () => tools.everyones(),
      endTool: async (id) => { await endKey(id); team.changed() },
      allVisits: () => people.signIns(token),
      endVisit: async (id) => {
        const visit = people.signIns(token).find((v) => v.id === id)
        if (!visit) throw new DbError('This sign-in has ended already.')
        await people.signOutOne(id)
        await actions.note(person, { kind: 'signed-out', about: visit.personName, ...(visit.browser ? { more: visit.browser } : {}) })
        team.changed()
      },
      endVisits: async (id) => { await signOut(someone(id)); team.changed() },
      teamActions: (search) => actions.find(search),
    }
    if (person.admin) return calls
    const refuse = (): never => { throw new DbError('Only an administrator can do this.', { code: 'NO_ACCESS' }) }
    return Object.fromEntries(Object.keys(calls).map((name) => [name, refuse]))
  }

  /** The calls of one person. Every one that touches a database asks for the rights first. */
  calls(person: TeamPerson, page: string, token = ''): Calls {
    const { team } = this
    const right = (id: string): Right => team.right(person, id)
    /** For what cannot leave out the columns that are kept from this person. */
    const whole = (id: string): Right => {
      const r = right(id)
      if (r.limited) throw new DbError('This is not offered here, because some of this database is kept from you.', { code: 'PRIVATE' })
      return r
    }
    const reading = (id: string): Workspace => { right(id); return team.workspace(person.id, id, false) }
    const writing = (id: string): Workspace => {
      if (right(id).access !== 'write') throw new DbError(right(id).access === 'ask' ? 'Someone else has to say yes to your changes here.' : 'You may only read here.', { code: right(id).access === 'ask' ? 'NEEDS_APPROVAL' : 'READ_ONLY' })
      return team.workspace(person.id, id, true)
    }
    const slot = (tab: string): string => `${page}/${String(tab).slice(0, 100)}`
    const place = (id: string, database: string): string => (hasSchemas(right(id).profile.engine) ? database : '')
    const shown = (r: Right, set: ResultSet): ResultSet => (r.limited ? withoutHidden(set, r.hidden) : set)
    const describe = async (id: string, database: string, schema: string, table: string): Promise<TableDetail> => {
      const r = right(id)
      if (isHiddenTable(r.hidden, table)) throw new DbError('This table is kept from you.', { code: 'PRIVATE' })
      const detail = await reading(id).describe(database, schema, table)
      return r.limited ? detailWithoutHidden(detail, r.hidden) : detail
    }
    /** Looks at the conditions that a person typed, and leaves out nothing that would tell a hidden value. */
    const guardBrowse = (r: Right, request: BrowseRequest): void => {
      for (const name of [...request.filters.map((f) => f.column), ...(request.sort ? [request.sort.column] : [])]) if (isHiddenColumn(r.hidden, name)) throw new DbError(`${name} is kept from you.`, { code: 'PRIVATE' })
      if (!request.rawWhere.trim()) return
      if (!isRelational(r.profile.engine)) { if (r.limited) throw new DbError('Conditions cannot be typed here, because some of this database is kept from you.', { code: 'PRIVATE' }); return }
      const objection = team.readObjection(r, `SELECT 1 FROM ${qualified(request.schema, request.table, r.profile.engine)} WHERE ${request.rawWhere}`)
      if (objection) throw objection
    }
    const read = async (id: string, database: string, sql: string, maxRows: number, key: string, signal = AbortSignal.timeout(300_000)): Promise<ResultSet> => {
      const r = right(id)
      const objection = team.readObjection(r, sql)
      if (objection) throw objection
      const from = performance.now()
      try {
        const set = shown(r, await reading(id).readOnce(key, place(id, database) || database, sql, Math.min(Math.max(1, maxRows), MOST_ROWS), signal))
        await team.note(person, r, { database, sql, ms: performance.now() - from, ok: true, rows: set.rows.length, change: false })
        return set
      } catch (error) {
        await team.note(person, r, { database, sql, ms: performance.now() - from, ok: false, rows: null, change: false, error: toErrorInfo(error).message })
        throw error
      }
    }
    const rehearsals = this.rehearsals.get(person.id) ?? new Rehearsals<Workspace>()
    this.rehearsals.set(person.id, rehearsals)
    /** Browsing is written down once for each table and day, not for every page. */
    const looked = async (r: Right, database: string, schema: string, table: string): Promise<void> => {
      const key = JSON.stringify([person.id, r.profile.id, database, schema, table])
      if ((this.looked.get(key) ?? 0) > Date.now() - DAY) return
      this.looked.set(key, Date.now())
      if (this.looked.size > 20_000) this.looked.delete(this.looked.keys().next().value!)
      await team.note(person, r, { database: database || schema, sql: `-- Looked through ${table}`, ms: 0, ok: true, rows: null, change: false })
    }

    return {
      // The team
      teamStatus: () => ({
        me: person, version: this.version, company: this.company && { name: this.company.name, only: this.company.only }, waiting: team.waiting(person), forms: this.forms.all(person).length,
        access: Object.fromEntries(team.rights(person).map((r) => [r.profile.id, { access: r.access, approves: r.approves, limited: r.limited, ai: r.ai }])),
      }),
      askTeam: (id, database, sql, reason) => team.ask(person, id, database, sql, reason),
      teamRequests: () => team.asked(person),
      answerTeam: (id, allow, note) => team.answer(person, id, allow === true, note),
      withdrawTeam: (id) => team.withdraw(person, id),
      teamRecord: (search, changesOnly) => team.entries(person, search, changesOnly === true),
      undoTeam: (id) => team.undo(person, id),
      ...this.adminCalls(person, token),
      changePassword: async (old, next) => { await team.people.changePassword(person.id, old, next); await this.actions.note(person, { kind: 'password', about: person.name }) },
      teamForms: () => this.forms.all(person),
      runForm: (id, values, reason) => this.forms.run(person, id, values, reason, slot('form')),
      applyForm: (id, token) => this.forms.apply(person, id, token),
      teamTools: () => this.tools.all(person),
      makeTool: async (name, changes, connections) => {
        const made = await this.tools.make(person, name, changes, connections)
        await this.actions.note(person, { kind: 'key-made', about: made.tool.name, more: person.name })
        return made
      },
      removeTool: async (id) => {
        const was = this.tools.all(person).find((t) => t.id === id)
        await this.tools.remove(person, id)
        if (was) await this.actions.note(person, { kind: 'key-removed', about: was.name, more: person.name })
      },

      // Connections. Where a server is and who signs in there is nothing that everyone has to know.
      listProfiles: (): ProfileSummary[] => team.rights(person).map(({ profile, access }) => ({
        ...profile, host: '', user: '', startSql: '', savedSecrets: [], readOnly: access !== 'write',
        tls: { mode: profile.tls.mode, caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
      }) as ProfileSummary),
      connect: (id) => reading(id).connect(),
      disconnect: () => {},
      info: (id, database) => reading(id).info(database),
      objects: async (id, database, schema) => {
        const { hidden } = right(id)
        return (await reading(id).catalog(database, (s) => s.listObjects(schema))).filter((o) => !isHiddenTable(hidden, o.name))
      },
      table: describe,
      columns: async (id, database, schema) => {
        const { hidden } = right(id)
        const all = await reading(id).catalog(database, (s) => s.columnNames(schema))
        return Object.fromEntries(Object.entries(all).filter(([t]) => !isHiddenTable(hidden, t)).map(([t, names]) => [t, names.filter((n) => !isHiddenColumn(hidden, n))]))
      },
      definition: (id, database, schema, object) => { whole(id); return reading(id).catalog(database, (s) => s.definition(schema, object)) },
      definitions: (id, database, schema) => { whole(id); return reading(id).catalog(database, (s) => readDefinitions(s, schema)) },
      replication: (id, database) => { whole(id); return reading(id).catalog(database, readReplication) },
      codeTables: (id, database, schema, table) => { whole(id); return readCodeTables(reading(id), database, schema, table) },
      diagram: (id, database, schema) => { whole(id); return reading(id).catalog(database, (s) => s.diagram(schema)) },
      shape: (id, database, schema) => { whole(id); return reading(id).shape(database, schema) },
      checkUp: (id, database, schema) => { whole(id); return reading(id).catalog(database, (s) => checkUp(s, right(id).profile.engine, schema)) },

      // Reading
      browse: async (id, tab, database, request) => {
        const r = right(id)
        guardBrowse(r, request)
        const found = await reading(id).browse(slot(tab), database, { ...request, limit: Math.min(request.limit, 1000) }, await describe(id, database, request.schema, request.table))
        await looked(r, database, request.schema, request.table)
        return { ...found, result: shown(r, found.result) }
      },
      count: async (id, tab, database, request) => { guardBrowse(right(id), request); return reading(id).count(slot(tab), database, request, await describe(id, database, request.schema, request.table)) },
      summarizeColumn: async (id, tab, database, request, column) => {
        const r = right(id)
        guardBrowse(r, request)
        if (r.limited) whole(id)
        return reading(id).summarizeColumn(slot(tab), database, request, await describe(id, database, request.schema, request.table), column)
      },
      wholeValue: async (id, database, request, column) => {
        const r = whole(id)
        guardBrowse(r, request)
        const sql = browseSql({ ...request, limit: 2, offset: 0 }, await describe(id, database, request.schema, request.table), r.profile.engine)
        let at = -1
        const found: (string | null)[] = []
        await reading(id).export(database, sql, { columns: (columns) => { at = columns.findIndex((c) => c.name === column) }, rows: async (rows) => { for (const row of rows) found.push(row[at] as string | null) } }, AbortSignal.timeout(60_000))
        if (at < 0 || found.length !== 1) throw new DbError('This row is no longer there as it was. Refresh, and try again.')
        return found[0]!
      },
      find: async (id, tab, database, schema, table, request) => { whole(id); return reading(id).find(slot(tab), database, await describe(id, database, schema, table), request) },
      tryCard: (id, database, sql) => read(id, database, sql, CARD_ROWS, slot('card'), AbortSignal.timeout(35_000)),
      run: async (id, request) => {
        const r = right(id)
        const { engine } = r.profile
        const statements = splitStatements(request.script, engine)
        if (r.access !== 'write' || r.limited || statements.every((s) => !team.readObjection(r, s.sql))) {
          // Looked at up front, so that a script never stops half way for this reason.
          for (const s of statements) { const objection = team.readObjection(r, s.sql); if (objection) throw objection }
          const outcomes: Awaited<ReturnType<Workspace['run']>>['outcomes'] = []
          for (const s of statements) {
            try { outcomes.push({ sql: s.sql, start: s.start, results: [await read(id, request.database, s.sql, request.maxRows, slot(request.tab))] }) } catch (error) {
              outcomes.push({ sql: s.sql, start: s.start, results: [], error: toErrorInfo(error) })
              if (!request.goOn) break
            }
          }
          return { outcomes, skipped: statements.length - outcomes.length, inTransaction: false }
        }
        const workspace = writing(id)
        const report = await workspace.run(slot(request.tab), request.script, { database: request.database, maxRows: Math.min(Math.max(1, request.maxRows), MOST_ROWS), manualCommit: false, ...(request.goOn ? { goOn: true } : {}), undoIn: (names) => team.table(workspace, request.database, names) })
        for (const o of report.outcomes) {
          const last = o.results.at(-1)
          const back: RowsBack[] | null = o.undo ? [{ detail: await workspace.describe(place(id, request.database), o.undo.schema, o.undo.table), changes: o.undo.changes }] : null
          await team.note(person, r, { database: request.database, sql: o.sql, ms: last?.durationMs ?? 0, ok: !o.error, rows: last ? (last.affected ?? last.rows.length) : null, change: judge(o.sql, engine).effect !== 'read', ...(o.error ? { error: o.error.message } : {}), back })
        }
        return report
      },
      cancel: async (id, tab) => { right(id); await Promise.all([team.workspace(person.id, id, false).cancel(slot(tab)), ...(right(id).access === 'write' ? [team.workspace(person.id, id, true).cancel(slot(tab))] : [])]) },
      endTransaction: (id, tab, action) => writing(id).endTransaction(slot(tab), action),
      closeTab: async (id, tab) => { const r = team.rights(person).find((x) => x.profile.id === id); if (r) await Promise.all([team.workspace(person.id, id, false).closeSlot(slot(tab)), ...(r.access === 'write' ? [team.workspace(person.id, id, true).closeSlot(slot(tab))] : [])]) },
      resultSource: (id, database, sql, columns) => { whole(id); return reading(id).resultSource(database, sql, columns) },
      export: async (id, database, request) => {
        const r = right(id)
        const { engine } = r.profile
        const browse = 'browse' in request.source ? request.source.browse : null
        if (browse) guardBrowse(r, browse)
        const sql = browse ? browseSql(browse, await describe(id, database, browse.schema, browse.table), engine, false) : (request.source as { sql: string }).sql
        const objection = browse ? null : team.readObjection(r, sql)
        if (objection) throw objection
        // Rows pass through here one by one, so what is kept from this person is left out on the way.
        const guarded = (sink: StreamSink): StreamSink => {
          if (!r.limited) return sink
          let columns: ResultSet['columns'] = []
          const pick = (rows: ResultSet['rows']): ResultSet => withoutHidden({ columns, rows } as ResultSet, r.hidden)
          return { columns: (c) => { columns = c; return sink.columns(pick([]).columns) }, rows: (rows) => sink.rows(pick(rows).rows) }
        }
        const folder = join(this.folder, 'files')
        await mkdir(folder, { recursive: true })
        for (const [key, f] of this.files) if (f.until < Date.now()) { this.files.delete(key); void rm(f.path, { force: true }) }
        const token = newToken()
        const path = join(folder, token)
        const job = new AbortController()
        const late = setTimeout(() => job.abort(), 10 * 60_000)
        const from = performance.now()
        try {
          const done = await writeExport({ path, format: request.format, engine, table: browse && { schema: browse.schema, name: browse.table }, jobId: crypto.randomUUID() }, job, (sink) => reading(id).export(database, sql, guarded(sink), job.signal))
          const name = `${String(request.suggestedName).replace(/[/\\:*?"<>|\r\n]/g, '_').slice(0, 150)}.${extensionOf(request.format)}`
          this.files.set(token, { person: person.id, path, name, until: Date.now() + 10 * 60_000 })
          await team.note(person, r, { database, sql: `-- Saved as a file\n${sql}`, ms: performance.now() - from, ok: true, rows: done.rows, change: false })
          return { ...done, path: token }
        } finally { clearTimeout(late) }
      },
      cancelExport: () => {},

      // Changes
      rehearse: (id, database, sql) => {
        const workspace = writing(id)
        whole(id)
        return rehearsals.start(workspace, database, sql, (names) => team.table(workspace, database, names))
      },
      applyRehearsed: async (token) => {
        const { workspace, database, sql } = rehearsals.about(token)
        const r = right(workspace.profile.id)
        writing(workspace.profile.id)
        const from = performance.now()
        const done = await rehearsals.apply(token, true)
        if (done.applied) await team.note(person, r, { database, sql, ms: performance.now() - from, ok: true, rows: done.rows ?? null, change: true, back: rehearsals.back(done.token) })
        return done
      },
      undoRehearsed: async (token) => {
        const { profile } = rehearsals.place(token)
        const r = right(profile.id)
        writing(profile.id)
        const count = await rehearsals.undo(token)
        await team.note(person, r, { database: '', sql: '-- Took back the last change', ms: 0, ok: true, rows: count, change: true })
        return count
      },
      applyChanges: async (id, tab, database, schema, table, changes) => {
        const workspace = writing(id)
        const r = whole(id)
        const detail = await workspace.describe(database, schema, table)
        const from = performance.now()
        let undo: Parameters<Workspace['applyChanges']>[2] | null = null
        const count = await workspace.applyChanges(slot(tab), database, changes, detail, (back) => { undo = back })
        await team.note(person, r, { database, sql: `-- Edited ${count === 1 ? 'one row' : `${count} rows`} of ${table}`, ms: performance.now() - from, ok: true, rows: count, change: true, back: undo && [{ detail, changes: undo }] })
        return { count, undo }
      },
      applySchema: async (id, database, statements) => {
        const workspace = writing(id)
        const r = right(id)
        const from = performance.now()
        const sql = statements.map((s) => `${s};`).join('\n')
        try { await workspace.applySchema(database, statements) } catch (error) {
          await team.note(person, r, { database, sql, ms: performance.now() - from, ok: false, rows: null, change: true, error: toErrorInfo(error).message })
          throw error
        }
        await team.note(person, r, { database, sql, ms: performance.now() - from, ok: true, rows: null, change: true })
      },

      // What is kept
      savedQueries: () => this.queries.all(person), saveQuery: (q) => this.queries.put(person, { ...q, short: q.short ?? '' }), removeQuery: (id) => this.queries.drop(person, id),
      dashboards: () => this.boards.all(person),
      saveDashboard: (d) => this.keepDashboard(person, d),
      removeDashboard: (id) => this.boards.drop(person, id),
      plugins: () => this.pluginsOf(person).get(), savePlugin: (p) => { const file = this.pluginsOf(person); return file.set(withPlugin(file.get(), p)) }, removePlugin: (id) => { const file = this.pluginsOf(person); return file.set(file.get().filter((p) => p.id !== id)) },
      notebooks: () => this.books.all(person),
      saveNotebook: (n) => this.keepNotebook(person, n),
      removeNotebook: (id) => this.books.drop(person, id),
      history: async (search) => (await team.entries(person, search, false)).filter((e) => e.person === person.id && !e.sql.startsWith('--')).map((e): HistoryEntry => ({ id: e.id, at: e.at, connectionId: e.connectionId, connectionName: e.connectionName, database: e.database, sql: e.sql, durationMs: e.ms, ok: e.ok, rows: e.rows, ...(e.error ? { error: e.error } : {}) })),
      getSettings: () => this.mine(person).get().settings,
      saveSettings: (s) => { const file = this.mine(person); return file.set({ ...file.get(), settings: { ...parseSettings(s), checkUpdates: false } }) },
      getTabs: () => this.mine(person).get().tabs,
      saveTabs: (tabs) => { const file = this.mine(person); const kept = list<SavedTab>(tabs).slice(0, MOST_TABS); if (JSON.stringify(kept).length > 3_000_000) throw new DbError('The open tabs are too large to keep.'); return file.set({ ...file.get(), tabs: kept }) },
      setUnsavedEdits: () => {}, keepWindow: () => {}, windowStart: () => null, busyElsewhere: () => false,

      // What the page asks for when it opens, and has no use for here
      migrationFolder: () => null, findConnections: () => [], discover: () => ({ servers: [], containers: false }), meanings: () => [], dataChecks: () => [], schedules: () => [], sharedFolder: () => null, keptShapes: () => [], branches: () => [], combinedTables: () => [], newerVersion: () => null, toolServers: () => [], aiClients: () => [], aiHistory: () => [], aiLog: () => [],
      affected: () => null,
      aiStatus: () => ({ enabled: false, access: {}, trusts: [], command: '', args: [], clients: [], temporaryLocation: false }),
      assistant: () => ({ service: 'claude', url: '', model: '', hasKey: false, ready: false, explores: [] }),
    }
  }

  async close(): Promise<void> {
    await this.team.close()
    await Promise.all([this.forms.settled(), this.tools.settled(), this.actions.settled()])
    await Promise.all([this.queries.settled(), this.boards.settled(), this.books.settled(), ...[...this.own.values()].map((f) => f.settled())])
    await rm(join(this.folder, 'files'), { recursive: true, force: true })
  }
}
