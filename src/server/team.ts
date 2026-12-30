import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DbError, toErrorInfo } from '../core/errors'
import { backOf, changedBy, countOf, reportOf, sameOutcome, type Rehearsed } from '../core/rehearse'
import { Workspace, type RowsBack } from '../core/workspace'
import { JsonFile } from '../main/store'
import { parseProfile, parseSecrets } from '../main/validate'
import { hidesAnything, isHiddenColumn, isHiddenTable, privacyObjection, readNames } from '../shared/privacy'
import { aiReadObjection, judge, outsideObjection, redact, rehearsable, splitStatements, tokenize } from '../shared/sql'
import { EVERYONE, type TeamAccess, type TeamConnection, type TeamEntry, type TeamGrant, type TeamPerson, type TeamReach, type TeamRequest } from '../shared/team'
import { hasSchemas, isFile, mainSchema, type ConnectionProfile, type Engine, type Hidden, type RehearsedTable, type RowChange, type SecretName, type Secrets, type TableDetail } from '../shared/types'
import type { People } from './people'
import type { Vault } from './vault'

interface KeptConnection { profile: ConnectionProfile; secrets: string; grants: TeamGrant[]; ai?: boolean }
type KeptRequest = Omit<TeamRequest, 'mayAnswer' | 'mine'> & { formId?: string }
type KeptEntry = Omit<TeamEntry, 'undo' | 'changed'> & { back?: true; undone?: true }
interface KeptRows { database: string; changed: RehearsedTable[]; back: { schema: string; table: string; changes: RowChange[] }[] }
/** What a person may do with one connection, from all that was granted. */
export interface Right { profile: ConnectionProfile; access: TeamAccess; approves: boolean; hidden: Hidden; limited: boolean; ai: boolean }

const RANK: Record<TeamAccess, number> = { read: 0, ask: 1, write: 2 }
const IDLE_MS = 15 * 60_000
const IN_MEMORY = 5000
const MOST_WAITING = 200
const list = <T>(raw: unknown): T[] => { if (!Array.isArray(raw)) throw new Error('Expected a list'); return raw as T[] }
/** SQL Server starts a new statement at these words without any separator before them. */
const STARTS = /^(?:COMMIT|ROLLBACK|SAVE|TRAN|TRANSACTION|EXEC|EXECUTE|DROP|ALTER|CREATE|GRANT|REVOKE|DENY|TRUNCATE|KILL|USE|WAITFOR|BACKUP|RESTORE|SHUTDOWN|RECONFIGURE|DBCC|BULK|OPENROWSET|OPENQUERY|OPENDATASOURCE|DECLARE|IF|WHILE|GOTO)$/

/** Whether a change may run before anyone said yes, because all of it can be taken back. */
export function safeToRehearse(sql: string, engine: Engine): boolean {
  if (!rehearsable(sql, engine)) return false
  if (engine === 'mssql' && tokenize(sql, engine).some((t) => t.kind === 'word' && STARTS.test(t.text.toUpperCase()))) return false
  return splitStatements(sql, engine).every((s) => !outsideObjection(s.sql, engine))
}
export const without = (tables: RehearsedTable[], hidden: Hidden): RehearsedTable[] => tables.filter((t) => !isHiddenTable(hidden, t.name)).map((t) => {
  const keep = t.columns.flatMap((c, i) => (isHiddenColumn(hidden, c) ? [] : [i]))
  const pick = (row: (string | null)[] | null): (string | null)[] | null => row && keep.map((i) => row[i] ?? null)
  return keep.length === t.columns.length ? t : { ...t, columns: keep.map((i) => t.columns[i]!), rows: t.rows.map((r) => ({ ...r, before: pick(r.before), after: pick(r.after) })) }
})

/** What a change did, for someone who may not read the table: the first column, which mostly says which row it is, and what changed. */
export const onlyTouched = (tables: RehearsedTable[]): RehearsedTable[] => tables.map((t) => {
  if (t.why) return { ...t, columns: [], rows: [], gap: t.gap ?? 'It changes along with this.' }
  const keep = t.columns.flatMap((_, i) => (i === 0 || t.rows.some((r) => r.after && r.before?.[i] !== r.after[i]) ? [i] : []))
  const pick = (row: (string | null)[] | null): (string | null)[] | null => row && keep.map((i) => row[i] ?? null)
  return { ...t, columns: keep.map((i) => t.columns[i]!), rows: t.rows.map((r) => ({ ...r, before: pick(r.before), after: pick(r.after) })) }
})
/** The connections of a team, who may do what with them, what was asked for, and what was done. */
export class Team {
  private readonly connections: JsonFile<KeptConnection[]>
  private readonly requests: JsonFile<KeptRequest[]>
  private readonly workspaces = new Map<string, { workspace: Workspace; connection: string; used: number }>()
  private readonly answering = new Set<string>()
  private readonly waiters = new Set<() => void>()
  private record: KeptEntry[] = []
  private tail: Promise<unknown> = Promise.resolve()
  private readonly sweep: NodeJS.Timeout
  /** Called when something has changed that open pages show. */
  changed = (): void => {}
  /** What a form lets a person do with its connection. */
  formRight = (_person: TeamPerson, _form: string): Right | null => null

  constructor(private readonly folder: string, private readonly vault: Vault, readonly people: People) {
    this.connections = new JsonFile(join(folder, 'connections.json'), [], list<KeptConnection>)
    this.requests = new JsonFile(join(folder, 'requests.json'), [], list<KeptRequest>)
    this.readRecord()
    this.sweep = setInterval(() => { for (const [key, w] of this.workspaces) if (w.used < Date.now() - IDLE_MS) this.drop(key) }, 60_000)
    this.sweep.unref()
  }

  // Rights

  private kept(id: string): KeptConnection {
    const found = this.connections.get().find((c) => c.profile.id === id)
    if (!found) throw new DbError('This connection is gone.')
    return found
  }
  profile(id: string): ConnectionProfile { return this.kept(id).profile }
  nameOf(id: string): string { return this.connections.get().find((c) => c.profile.id === id)?.profile.name ?? '' }
  /** Whether people may let AI tools use this connection. */
  forTools(id: string): boolean { return this.kept(id).ai === true }
  right(person: TeamPerson, id: string): Right {
    const found = this.connections.get().find((c) => c.profile.id === id)
    const grants = found?.grants.filter((g) => g.person === EVERYONE || g.person === person.id) ?? []
    // The same words for one that does not exist, so that no one can look for what there is.
    if (!found || !grants.length) throw new DbError('You may not use this connection.', { code: 'NO_ACCESS' })
    // What is granted to a person by name counts instead of what everyone gets.
    const own = grants.filter((g) => g.person === person.id)
    const { access, approves, hidden } = own[0] ?? grants[0]!
    if (access === 'none') throw new DbError('You may not use this connection.', { code: 'NO_ACCESS' })
    return { profile: found.profile, access: found.profile.readOnly ? 'read' : access, approves, hidden, limited: hidesAnything(hidden) || hidden.cover === true, ai: found.ai === true }
  }
  rights(person: TeamPerson): Right[] {
    return this.connections.get().flatMap((c) => { try { return [this.right(person, c.profile.id)] } catch { return [] } }).sort((a, b) => a.profile.name.localeCompare(b.profile.name))
  }

  // Connections

  private secretsOf(c: KeptConnection): Secrets { return JSON.parse(this.vault.open(c.secrets)) as Secrets }
  private shown(c: KeptConnection): TeamConnection {
    let saved: SecretName[] = []
    try { saved = Object.keys(this.secretsOf(c)) as SecretName[] } catch { /* Saved with another key. It has to be typed again. */ }
    return { profile: { ...c.profile, savedSecrets: saved }, grants: c.grants, ai: c.ai === true }
  }
  all(): TeamConnection[] { return this.connections.get().map((c) => this.shown(c)).sort((a, b) => a.profile.name.localeCompare(b.profile.name)) }
  /** Checks what an administrator typed. A command that runs on the server is never taken from a page. */
  private accept(raw: ConnectionProfile): ConnectionProfile {
    const { before: _command, folder: _folder, ...profile } = parseProfile({ ...raw, id: String(raw.id || crypto.randomUUID()) })
    if (isFile(profile.engine)) throw new DbError('A team server connects to database servers, not to files.')
    return profile
  }
  private secretsFor(profile: ConnectionProfile, given: Secrets): Secrets {
    const before = this.connections.get().find((c) => c.profile.id === profile.id)
    const next = parseSecrets(given)
    if (!before) return next
    // A saved password must not be sent to another server than the one it was given for.
    const place = (p: ConnectionProfile): string => JSON.stringify([p.engine, p.host.toLowerCase(), p.port, p.user, p.tls, p.ssh, p.proxy ?? null, p.srv ?? false, p.options ?? ''])
    if (place(before.profile) === place(profile)) return { ...this.secretsOf(before), ...next }
    if (this.shown(before).profile.savedSecrets.some((name) => next[name] === undefined)) throw new DbError('The server, the user or the encryption is different now, so enter the password again.', { code: 'PASSWORD_AGAIN' })
    return next
  }
  async test(raw: ConnectionProfile, given: Secrets): Promise<Awaited<ReturnType<Workspace['connect']>>> {
    const profile = this.accept(raw)
    const workspace = new Workspace({ ...profile, readOnly: true }, this.secretsFor(profile, given))
    try { return await workspace.connect() } finally { await workspace.close() }
  }
  async save(raw: ConnectionProfile, given: Secrets, grants: TeamGrant[], ai = false): Promise<TeamConnection> {
    const profile = this.accept(raw)
    const secrets = this.secretsFor(profile, given)
    const known = new Set(this.people.all().map((p) => p.id))
    const checked = [...new Map(list<TeamGrant>(grants).filter((g) => g.person === EVERYONE || known.has(g.person)).map((g): [string, TeamGrant] => {
      if (!Object.hasOwn(RANK, g.access) && !(g.access === 'none' && g.person !== EVERYONE)) throw new DbError('Say what each person may do.')
      return [g.person, { person: g.person, access: g.access, approves: g.approves === true && g.access !== 'none', hidden: { tables: readNames((g.hidden?.tables ?? []).join()), columns: readNames((g.hidden?.columns ?? []).join()), ...(g.hidden?.cover === true ? { cover: true } : {}) } }]
    })).values()]
    const next: KeptConnection = { profile, secrets: this.vault.close(JSON.stringify(secrets)), grants: checked, ai: ai === true }
    const all = this.connections.get()
    await this.connections.set(all.some((c) => c.profile.id === profile.id) ? all.map((c) => (c.profile.id === profile.id ? next : c)) : [...all, next])
    this.forget(profile.id)
    this.changed()
    return this.shown(next)
  }
  async remove(id: string): Promise<void> {
    this.kept(id)
    await this.connections.set(this.connections.get().filter((c) => c.profile.id !== id))
    this.forget(id)
    this.changed()
  }

  /** What a person can reach here, by name or like everyone. */
  reach(person: TeamPerson): TeamReach['connections'] {
    return this.connections.get().flatMap((c) => {
      const right = this.rightOr(person, c.profile.id)
      const given = (to: string): TeamGrant['access'] | null => c.grants.find((g) => g.person === to)?.access ?? null
      return [{ id: c.profile.id, name: c.profile.name, environment: c.profile.environment, access: right?.access ?? null, approves: right?.approves === true, hides: right?.limited === true, ai: right?.ai === true, own: given(person.id), everyone: given(EVERYONE) as TeamAccess | null }]
    }).sort((a, b) => a.name.localeCompare(b.name))
  }
  /** Gives one person another access, and leaves everything else about the connection as it is. */
  async regrant(person: string, id: string, access: TeamGrant['access'] | null): Promise<{ name: string; before: TeamGrant[]; after: TeamGrant[] }> {
    const c = this.kept(id)
    if (access !== null && access !== 'none' && !Object.hasOwn(RANK, access)) throw new DbError('Say what each person may do.')
    // What is hidden from everyone does not come into sight because someone gets another access.
    const [own, everyone] = [person, EVERYONE].map((who) => c.grants.find((g) => g.person === who))
    // Someone who was kept out has nothing hidden by name, which does not mean that they may see it all.
    const from = own && !(own.access === 'none' && !hidesAnything(own.hidden) && !own.hidden.cover) ? own : everyone
    const rest = c.grants.filter((g) => g.person !== person)
    const after = access === null ? rest : [...rest, { person, access, approves: access !== 'none' && (own ?? everyone)?.approves === true, hidden: from?.hidden ?? { tables: [], columns: [] } }]
    await this.connections.set(this.connections.get().map((x) => (x.profile.id === id ? { ...x, grants: after } : x)))
    for (const [key, w] of this.workspaces) if (w.connection === id && (JSON.parse(key) as string[])[0] === person) this.drop(key)
    this.changed()
    return { name: c.profile.name, before: c.grants, after }
  }

  /** The own connections of a person. Those for reading are told so at the server too, where it can be. */
  workspace(person: string, id: string, forChanges: boolean): Workspace {
    const key = JSON.stringify([person, id, forChanges])
    const open = this.workspaces.get(key)
    if (open) { open.used = Date.now(); return open.workspace }
    const c = this.kept(id)
    const workspace = new Workspace(forChanges ? c.profile : { ...c.profile, readOnly: true }, this.secretsOf(c))
    this.workspaces.set(key, { workspace, connection: id, used: Date.now() })
    return workspace
  }
  private drop(key: string): void {
    const open = this.workspaces.get(key)
    this.workspaces.delete(key)
    void open?.workspace.close().catch(() => {})
  }
  private forget(connection: string): void { for (const [key, w] of this.workspaces) if (w.connection === connection) this.drop(key) }
  forgetPerson(person: string): void { for (const key of this.workspaces.keys()) if ((JSON.parse(key) as string[])[0] === person) this.drop(key) }

  async table(workspace: Workspace, database: string, names: string[]): Promise<TableDetail | null> {
    try {
      const { engine, database: own } = workspace.profile
      if (names.length > 2) return null
      const place = hasSchemas(engine) ? database : ''
      const main = hasSchemas(engine) ? mainSchema(engine, engine === 'oracle' ? (await workspace.info(place)).schemas : []) : database || own
      const detail = await workspace.describe(place, names.length === 2 ? names[0]! : main, names.at(-1)!)
      return detail.kind === 'table' && detail.rowKey.length ? detail : null
    } catch { return null }
  }

  // The record

  private readRecord(): void {
    const path = join(this.folder, 'record.jsonl')
    if (!existsSync(path)) return
    const byId = new Map<string, KeptEntry>()
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line) continue
      // The last line can be cut short when the server was switched off.
      try { const one = JSON.parse(line) as KeptEntry; byId.set(one.id, { ...byId.get(one.id), ...one }) } catch { continue }
    }
    this.record = [...byId.values()].slice(-IN_MEMORY)
  }
  private append(line: object): Promise<void> {
    const work = this.tail.then(() => appendFile(join(this.folder, 'record.jsonl'), `${JSON.stringify(line)}\n`, { mode: 0o600 }))
    this.tail = work.catch(() => {})
    return work
  }
  private rowsPath(id: string): string { return join(this.folder, 'rows', id) }
  private async rowsOf(id: string): Promise<KeptRows | null> {
    try { return JSON.parse(this.vault.open(await readFile(this.rowsPath(id), 'utf8'))) as KeptRows } catch { return null }
  }
  /** Writes down what was done. A change that cannot be written down is still told to the person as done. */
  async note(person: TeamPerson, right: Right, one: Pick<TeamEntry, 'sql' | 'ms' | 'ok' | 'rows' | 'change'> & Partial<Pick<TeamEntry, 'error' | 'reason' | 'approvedBy' | 'form' | 'tool'>> & { database: string; back?: RowsBack[] | null }): Promise<string> {
    const { back, ...rest } = one
    const { profile } = right
    const entry: KeptEntry = { ...rest, id: crypto.randomUUID(), at: Date.now() - Math.round(one.ms), person: person.id, personName: person.name, connectionId: profile.id, connectionName: profile.name, database: one.database || profile.database, sql: redact(one.sql, profile.engine).slice(0, 20_000), ...(back?.length ? { back: true } : {}) }
    if (back?.length) {
      const rows: KeptRows = { database: one.database, changed: changedBy(back), back: back.map((b) => ({ schema: b.detail.schema, table: b.detail.name, changes: b.changes })) }
      await mkdir(join(this.folder, 'rows'), { recursive: true })
      await writeFile(this.rowsPath(entry.id), this.vault.close(JSON.stringify(rows)), { mode: 0o600 })
    }
    this.record = [...this.record, entry].slice(-IN_MEMORY)
    await this.append(entry)
    if (one.change) this.changed()
    return entry.id
  }
  private rightOr(person: TeamPerson, connection: string): Right | null { try { return this.right(person, connection) } catch { return null } }
  private sees(person: TeamPerson, e: Pick<KeptEntry, 'person' | 'connectionId'>): boolean {
    return person.admin || e.person === person.id || this.rightOr(person, e.connectionId)?.approves === true
  }
  async entries(person: TeamPerson, search: string, changesOnly: boolean): Promise<TeamEntry[]> {
    const word = String(search).trim().toLowerCase()
    const found = this.record.filter((e) => this.sees(person, e) && (!changesOnly || e.change) && (!word || [e.sql, e.personName, e.connectionName, e.reason ?? ''].some((t) => t.toLowerCase().includes(word)))).slice(-300).reverse()
    return Promise.all(found.map(async ({ back, undone, ...e }, i): Promise<TeamEntry> => {
      const right = this.rightOr(person, e.connectionId)
      // Rows are for those who may read them, and only for the newest, because each is a file.
      const rows = back && right && i < 60 ? await this.rowsOf(e.id) : null
      const may = back && right && (right.approves || right.access === 'write')
      return { ...e, ...(e.form && !right && !person.admin ? { sql: `-- ${e.form}` } : {}), ...(rows ? { changed: without(rows.changed, right!.hidden) } : {}), ...(undone ? { undo: 'done' as const } : may ? { undo: 'possible' as const } : {}) }
    }))
  }
  async undo(person: TeamPerson, id: string): Promise<number> {
    const entry = this.record.find((e) => e.id === id)
    if (!entry?.back || entry.undone || !this.sees(person, entry) || this.answering.has(id)) throw new DbError('This change can no longer be undone.')
    const right = this.right(person, entry.connectionId)
    if (right.profile.readOnly || !(right.approves || right.access === 'write')) throw new DbError('You may not change anything here.', { code: 'NO_ACCESS' })
    this.answering.add(id)
    try {
      const rows = await this.rowsOf(id)
      if (!rows) throw new DbError('The rows as they were are gone, so this can no longer be undone.')
      const workspace = this.workspace(person.id, entry.connectionId, true)
      const place = hasSchemas(right.profile.engine) ? rows.database : ''
      const groups = await Promise.all(rows.back.map(async (b): Promise<RowsBack> => ({ detail: await workspace.describe(place, b.schema, b.table), changes: b.changes })))
      const from = performance.now()
      const count = await workspace.applyAll('undo', rows.database, groups)
      const done = { undone: true as const, undoneBy: person.name }
      this.record = this.record.map((e) => (e.id === id ? { ...e, ...done } : e))
      await this.append({ id, ...done })
      await this.note(person, right, { database: rows.database, sql: `-- Took back what ${entry.personName} did:\n${entry.sql}`, ms: performance.now() - from, ok: true, rows: count, change: true })
      return count
    } finally { this.answering.delete(id) }
  }

  // Changes that wait for someone else

  private seenPath(id: string): string { return join(this.folder, 'waiting', id) }
  private view(person: TeamPerson, r: KeptRequest): TeamRequest {
    const right = this.rightOr(person, r.connectionId)
    const mine = r.person === person.id
    const report = r.report && (right || mine) ? { ...r.report, tables: right ? without(r.report.tables, right.hidden) : onlyTouched(r.report.tables) } : null
    const { formId: _form, ...shown } = r
    return { ...shown, ...(r.form && !right && !person.admin ? { sql: `-- ${r.form}`, dangers: [] } : {}), report, mine, mayAnswer: r.state === 'waiting' && (mine ? this.ownTool(person, r) : right?.approves === true) }
  }
  /** What an AI tool asks for in the name of a person who may make changes alone is for that person to answer. */
  private ownTool(person: TeamPerson, r: KeptRequest): boolean {
    return r.tool !== undefined && (r.formId ? this.formRight(person, r.formId) : this.rightOr(person, r.connectionId))?.access === 'write'
  }
  /** One request, or null when it is not for this person. */
  request(person: TeamPerson, id: string): TeamRequest | null {
    const r = this.requests.get().find((x) => x.id === id)
    return r && this.sees(person, r) ? this.view(person, r) : null
  }
  /** Ends when someone has answered, or when the time is up. */
  async answered(person: TeamPerson, id: string, signal: AbortSignal): Promise<TeamRequest | null> {
    const now = this.request(person, id)
    if (now?.state !== 'waiting' || signal.aborted) return now
    await new Promise<void>((resolve) => {
      const done = (): void => { this.waiters.delete(done); signal.removeEventListener('abort', done); resolve() }
      this.waiters.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
    return this.answered(person, id, signal)
  }
  asked(person: TeamPerson): TeamRequest[] {
    return this.requests.get().filter((r) => this.sees(person, r)).slice(-200).reverse().map((r) => this.view(person, r))
  }
  waiting(person: TeamPerson): number { return this.requests.get().filter((r) => this.view(person, r).mayAnswer).length }
  private put(next: KeptRequest): Promise<void> {
    const all = this.requests.get()
    const rest = all.some((r) => r.id === next.id) ? all.map((r) => (r.id === next.id ? next : r)) : [...all, next]
    return this.requests.set([...rest.filter((r) => r.state !== 'waiting').slice(-1000), ...rest.filter((r) => r.state === 'waiting')].sort((a, b) => a.at - b.at))
  }
  private async rehearse(person: string, connection: string, database: string, sql: string, keep?: (now: Rehearsed) => boolean): Promise<Rehearsed> {
    const workspace = this.workspace(person, connection, true)
    return workspace.rehearse(database, sql, (names) => this.table(workspace, database, names), new AbortController().signal, keep)
  }
  private async keepSeen(id: string, seen: Rehearsed): Promise<void> {
    await mkdir(join(this.folder, 'waiting'), { recursive: true })
    const plain = { ...seen, tables: seen.tables.map(({ before: _before, fresh: _fresh, ...t }) => t) }
    await writeFile(this.seenPath(id), this.vault.close(JSON.stringify(plain)), { mode: 0o600 })
  }
  async ask(person: TeamPerson, connection: string, database: string, sql: string, reason: string, { form, tool }: { form?: { id: string; name: string; right: Right }; tool?: string } = {}): Promise<TeamRequest> {
    const right = form?.right ?? this.right(person, connection)
    const { profile } = right
    if (right.access === 'read') throw new DbError('You may only read here.', { code: 'READ_ONLY' })
    const text = String(sql).trim()
    const why = String(reason).trim().slice(0, 2000)
    if (!why) throw new DbError('Say why this change is needed. The person who answers sees it.')
    if (!text || text.length > 200_000) throw new DbError('Write the change first.')
    const statements = splitStatements(text, profile.engine)
    const judged = statements.map((s) => judge(s.sql, profile.engine))
    if (judged.every((j) => j.effect === 'read')) throw new DbError('This changes nothing, so you can run it yourself.')
    if (judged.some((j) => j.effect === 'transaction' || j.effect === 'session')) throw new DbError('Leave out statements such as BEGIN, COMMIT and SET. The change is saved as a whole.')
    for (const s of statements) { const objection = privacyObjection(s.sql, profile.engine, right.hidden); if (objection) throw new DbError(objection, { code: 'PRIVATE' }) }
    if (this.requests.get().filter((r) => r.state === 'waiting' && r.person === person.id).length >= MOST_WAITING) throw new DbError('Too many of your changes wait for an answer.')
    // Some tables cannot take a change back. Then nothing was run, and the request says so.
    const seen = safeToRehearse(text, profile.engine) ? await this.rehearse(person.id, connection, database, text).catch((error: unknown) => { if (toErrorInfo(error).code === 'NOT_REHEARSABLE') return null; throw error }) : null
    const id = crypto.randomUUID()
    if (seen) await this.keepSeen(id, seen)
    const request: KeptRequest = {
      id, at: Date.now(), person: person.id, personName: person.name, connectionId: connection, connectionName: profile.name, environment: profile.environment, engine: profile.engine, database, sql: text, reason: why,
      dangers: judged.flatMap((j) => j.dangers), report: seen && reportOf(seen, ''), state: 'waiting', ...(form ? { form: form.name, formId: form.id } : {}), ...(tool ? { tool } : {}),
    }
    await this.put(request)
    this.changed()
    return this.view(person, request)
  }
  private async done(request: KeptRequest, change: Partial<KeptRequest>): Promise<KeptRequest> {
    const next = { ...request, ...change, doneAt: Date.now() }
    await this.put(next)
    await rm(this.seenPath(request.id), { force: true })
    for (const tell of [...this.waiters]) tell()
    this.changed()
    return next
  }
  private open(id: string): KeptRequest {
    const request = this.requests.get().find((r) => r.id === id)
    if (request?.state !== 'waiting' || this.answering.has(id)) throw new DbError('This was answered already.')
    return request
  }
  async withdraw(person: TeamPerson, id: string): Promise<void> {
    const request = this.open(id)
    if (request.person !== person.id) throw new DbError('This was asked for by someone else.')
    await this.done(request, { state: 'withdrawn' })
  }
  async answer(person: TeamPerson, id: string, allow: boolean, note: string): Promise<TeamRequest> {
    const request = this.open(id)
    if (!this.view(person, request).mayAnswer) throw new DbError(request.person === person.id ? 'Someone else has to say yes to your own change.' : 'You may not answer this.', { code: 'NO_ACCESS' })
    const said = { byName: person.name, ...(String(note).trim() ? { note: String(note).trim().slice(0, 2000) } : {}) }
    this.answering.add(id)
    try {
      if (!allow) return this.view(person, await this.done(request, { ...said, state: 'declined' }))
      const asker = this.people.get(request.person)
      const right = asker?.state !== 'active' ? null : request.formId ? this.formRight(asker, request.formId) : this.rightOr(asker, request.connectionId)
      if (!asker || !right || right.access === 'read') throw new DbError(`${request.personName} may no longer change anything here. Decline it instead.`)
      const from = performance.now()
      const write = (ok: boolean, rows: number | null, error?: string, back?: RowsBack[] | null): Promise<string> => this.note(asker, right, { database: request.database, sql: request.sql, ms: performance.now() - from, ok, rows, change: true, reason: request.reason, approvedBy: person.name, ...(request.form ? { form: request.form } : {}), ...(request.tool ? { tool: request.tool } : {}), ...(error ? { error } : {}), ...(back ? { back } : {}) })
      let failure: string | undefined
      let rows: number | null = null
      let back: RowsBack[] | null = null
      try {
        if (request.report) {
          const seen = JSON.parse(this.vault.open(await readFile(this.seenPath(id), 'utf8'))) as Rehearsed
          const now = await this.rehearse(person.id, request.connectionId, request.database, request.sql, (n) => sameOutcome(seen, n))
          if (!now.kept) {
            await this.keepSeen(id, now)
            await this.put({ ...request, report: reportOf(now, '') })
            this.changed()
            throw new DbError('The data has changed since this was asked for, so it would do something else now. Nothing was saved. Look at what it does now, and answer again.', { code: 'CHANGED_SINCE' })
          }
          rows = countOf(now)
          back = backOf(now)
        } else {
          const { outcomes } = await this.workspace(person.id, request.connectionId, true).run('approved', request.sql, { database: request.database, maxRows: 100, manualCommit: false })
          const failed = outcomes.find((o) => o.error)
          if (failed) failure = outcomes.length > 1 ? `Statement ${outcomes.length}: ${failed.error!.message}` : failed.error!.message
          rows = outcomes.reduce<number | null>((sum, o) => { const n = o.results.at(-1)?.affected; return n === null || n === undefined ? sum : (sum ?? 0) + n }, null)
        }
      } catch (error) {
        if (error instanceof DbError && toErrorInfo(error).code === 'CHANGED_SINCE') throw error
        failure = toErrorInfo(error).message
      }
      await write(!failure, rows, failure, back)
      return this.view(person, await this.done(request, { ...said, state: failure ? 'failed' : 'saved', ...(failure ? { error: failure } : {}) }))
    } finally { this.answering.delete(id) }
  }

  /** Why this person may not run a statement alone, as an error, or null when they may. */
  readObjection(right: Right, sql: string): DbError | null {
    const objection = aiReadObjection(sql, right.profile.engine)
    if (objection) return new DbError(right.access === 'ask' ? `${objection} Ask for this change, and someone else can say yes to it.` : `${objection} You may only read here.`, { code: right.access === 'ask' ? 'NEEDS_APPROVAL' : 'READ_ONLY' })
    const hidden = privacyObjection(sql, right.profile.engine, right.hidden)
    return hidden ? new DbError(hidden.replace('The user keeps', 'An administrator keeps').replaceAll('the user keeps', 'an administrator keeps').replace('describe_table shows the others.', 'Open the table to see the others.'), { code: 'PRIVATE' }) : null
  }

  async close(): Promise<void> {
    clearInterval(this.sweep)
    await Promise.all([...this.workspaces.values()].map((w) => w.workspace.close().catch(() => {})))
    this.workspaces.clear()
    await Promise.all([this.connections.settled(), this.requests.settled(), this.people.settled(), this.tail])
  }
}
