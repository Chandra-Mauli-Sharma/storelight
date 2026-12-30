import { remoteOf } from '../../shared/remoteSqlite'
import { RELATIONSHIPS } from '../../shared/cypher'
import { dropSql, isRelation } from '../../shared/routines'
import { definitionPath } from '../../shared/elastic'
import { qdrantPath } from '../../shared/qdrant'
import { oracleWord } from '../../shared/oracle'
import { mongoCollection } from '../../shared/mongo'
import { reviewSql } from '../../shared/review'
import { judge, qualified, quoteIdent, rehearsable, splitStatements } from '../../shared/sql'
import type { Cell, DbObject, ProfileSummary, ResultSet, Secrets } from '../../shared/types'
import { renameSql } from '../../shared/ddl'
import { canBeOpen, isClipped } from '../../shared/types'
import { ask, withKeychain } from './dialogs'
import { AffectsOf } from './Affects'
import { Sql } from './Sql'
import { mssqlSignIn } from '../../shared/mssql'
import { api, errorInfo, SAVED_IN } from './request'
import { inTeam, mustAsk } from './team'
import { attempt, dropTabs, getState, hasTableEdits, loadObjects, newQuery, openTable, profileOf, setState, tableChanged, toast, type QueryTab, type Tab } from './state'

/** Connects, asking for a password or for trust in an SSH host when needed. What was typed already, and is not to be saved, is not asked for again. A failure is told to `failed`, or else shown as a message. */
export async function connect(id: string, typed: Secrets = {}, failed?: (text: string) => void): Promise<boolean> {
  if (getState().connected[id]) return true
  if (getState().connecting[id]) return false
  let profile = profileOf(id)
  if (!profile) return false
  setState((s) => ({ connecting: { ...s.connecting, [id]: true } }))
  try {
    if (inTeam) {
      // The server keeps the passwords, so there is nothing to ask this person.
      const info = await attempt(() => api.connect(id, {}, false))
      if (info) setState((s) => ({ connected: { ...s.connected, [id]: info } }))
      return info !== undefined
    }
    const secrets: Secrets = Object.fromEntries(Object.entries(typed).filter(([, value]) => value))
    let remember = !Object.keys(secrets).length
    const sshSecret = profile.ssh.auth === 'password' ? 'sshPassword' : null
    if (profile.ssh.enabled && sshSecret && secrets[sshSecret] === undefined && !profile.savedSecrets.includes(sshSecret)) {
      const answer = await ask({
        title: `SSH password for ${profile.name}`, confirm: 'Continue',
        input: { label: `Password for ${profile.ssh.user}@${profile.ssh.host}`, password: true, checkbox: `Save ${SAVED_IN}` },
      })
      if (!answer) return false
      secrets[sshSecret] = answer.text
      remember = answer.checked
    }
    /** Typed in place of a password that is locked in the keychain, so there is no use in saving it. */
    let typedOnly = false
    const askPassword = async (saves = true): Promise<boolean> => {
      const what = profile!.engine === 'mssql' && mssqlSignIn(profile!.options) === 'app' ? 'Secret' : profile!.engine === 'databricks' ? (profile!.user ? 'Secret' : 'Access token') : profile!.engine === 'cosmos' ? 'Key' : profile!.engine === 'qdrant' ? 'API key' : profile!.engine === 'sqlite' && remoteOf(profile!.file) ? 'Token' : profile!.engine !== 'snowflake' ? 'Password' : new URLSearchParams(profile!.options ?? '').get('key') ? 'Passphrase of the key' : 'Access token'
      const answer = await ask({
        title: `Connect to ${profile!.name}`, confirm: 'Connect',
        input: { label: `${what} for ${profile!.engine === 'sqlite' ? profile!.name : `${profile!.user && `${profile!.user}@`}${profile!.host}`}`, password: true, ...(saves ? { checkbox: `Save ${SAVED_IN}` } : {}) },
      })
      if (!answer) return false
      secrets.password = answer.text
      remember = remember && answer.checked
      return true
    }
    if (profile.proxy?.user && secrets.proxyPassword === undefined && !profile.savedSecrets.includes('proxyPassword')) {
      const answer = await ask({
        title: `Proxy password for ${profile.name}`, confirm: 'Continue',
        input: { label: `Password for ${profile.proxy.user}@${profile.proxy.host}`, password: true, checkbox: `Save ${SAVED_IN}` },
      })
      if (!answer) return false
      secrets.proxyPassword = answer.text
      remember = remember && answer.checked
    }
    if (!canBeOpen(profile) && secrets.password === undefined && !profile.savedSecrets.includes('password') && !(await askPassword())) return false
    for (;;) {
      try {
        const keep = remember && Object.keys(secrets).length > 0
        const opened = await withKeychain(() => api.connect(id, secrets, keep && !typedOnly), secrets.password === undefined && profile.savedSecrets.includes('password') ? { label: 'Type the password', run: async () => (typedOnly = await askPassword(false)) } : undefined)
        if (!opened) return false
        const info = opened.value
        const profiles = keep ? await api.listProfiles() : getState().profiles
        setState((s) => ({ connected: { ...s.connected, [id]: info }, profiles }))
        return true
      } catch (error) {
        const info = errorInfo(error)
        // Some servers have no password, so it is asked for once the server wants one.
        const wanted = info.code === 'NOAUTH' || ((['sqlite', 'duckdb', 'clickhouse', 'elastic', 'cassandra', 'dynamo', 'cosmos', 'snowflake', 'databricks', 'trino', 'influx', 'couch', 'neo4j', 'firestore', 'qdrant', 'kafka'].includes(profile.engine)) && ['AUTHENTICATION_FAILED', 'REQUIRED_PASSWORD'].includes(info.code ?? '') && !profile.savedSecrets.includes('password'))
        if (wanted && secrets.password === undefined) {
          if (!(await askPassword())) return false
          continue
        }
        if (info.code !== 'SSH_HOST_KEY_UNKNOWN') {
          const { name } = profile
          if (failed) failed(info.message)
          else toast(`${name}: ${info.message}`, 'bad', { label: 'Edit connection', run: () => setState({ editing: id }) })
          return false
        }
        const trusted = await ask({
          title: 'Trust this SSH server?', confirm: 'Trust and connect', deliberate: true,
          body: (
            <>
              <p>This is your first connection to <strong>{profile.ssh.host}</strong>. Check that its fingerprint is the one you expect.</p>
              <code className="block">{info.data?.['fingerprint']}</code>
            </>
          ),
        })
        if (!trusted) return false
        await api.trustHost(id, info.data!['fingerprint']!)
        setState({ profiles: await api.listProfiles() })
        profile = profileOf(id)!
      }
    }
  } catch (error) {
    toast(errorInfo(error).message, 'bad')
    return false
  } finally {
    setState((s) => ({ connecting: { ...s.connecting, [id]: false } }))
  }
}

export function forgetConnection(id: string): void {
  setState((s) => ({
    connected: Object.fromEntries(Object.entries(s.connected).filter(([key]) => key !== id)),
    objects: Object.fromEntries(Object.entries(s.objects).filter(([key]) => (JSON.parse(key) as string[])[0] !== id)),
  }))
}

const closed: Tab[] = []

/** Brings back the tab that was closed last, if its connection is still there. */
export async function reopenTab(): Promise<void> {
  const tab = closed.pop()
  if (!tab) return toast('No tab was closed.')
  const known = profileOf(tab.connectionId)
  // Dashboards and the like belong to no connection.
  if (tab.type !== 'query' && tab.connectionId !== null && (!known || !(await connect(known.id)))) return
  const id = crypto.randomUUID()
  setState((s) => ({ tabs: [...s.tabs, { ...tab, id, ...(tab.type === 'query' ? { question: undefined, ...(known ? {} : { connectionId: null }) } : {}) } as Tab], activeTab: id }))
}

/** Makes a small database with made-up data, for a first look around. */
export async function openSample(): Promise<void> {
  const made = await attempt(() => api.openSample())
  if (!made) return
  setState({ profiles: await api.listProfiles() })
  if (await connect(made.profile.id)) newQuery({ connectionId: made.profile.id, title: 'Sales by month', sql: made.sql, runs: true })
}

/** Asks before closing tabs that hold unsaved work. Returns false when the person keeps them. */
export async function closeTabs(ids: string[]): Promise<boolean> {
  const { status, tabs } = getState()
  const at = ids.map((id) => status[id])
  const edits = at.reduce((sum, s) => sum + (s?.edits ?? 0), 0)
  const open = at.some((s) => s?.transaction)
  if (edits || open) {
    const what = [edits ? `${edits} unsaved ${edits === 1 ? 'change' : 'changes'}` : '', open ? 'an open transaction' : ''].filter(Boolean).join(' and ')
    if (!(await ask({ title: 'Close and lose your work?', body: <p>You have {what}.</p>, confirm: 'Close anyway', danger: true }))) return false
  }
  for (const id of ids) {
    const tab = tabs.find((t) => t.id === id)
    if (tab?.connectionId) void api.closeTab(tab.connectionId, id).catch(() => {})
  }
  closed.push(...tabs.filter((t) => ids.includes(t.id) && (t.type !== 'query' || t.sql.trim())))
  closed.splice(0, closed.length - 20)
  dropTabs(ids)
  return true
}

/** Whether this page is a window that was opened for some tabs. */
export const ownWindow = new URLSearchParams(location.search).has('window')
/** Moves a tab to a window of its own. What it holds open on the server moves with it, but not what is only on this page. */
export async function toOwnWindow(id: string): Promise<void> {
  const { tabs, status, connected } = getState()
  const tab = tabs.find((t) => t.id === id)
  if (!tab || (ownWindow && tabs.length === 1)) return
  const s = status[id]
  if (s?.edits) return toast('Save or discard your changes first. Then the tab can move.')
  if (s?.transaction) return toast('Commit or roll back first. Then the tab can move.')
  if (s?.running) return toast('Wait for the query to finish, or stop it. Then the tab can move.')
  const { question: _question, runs: _runs, ...kept } = tab as QueryTab
  if (await attempt(async () => { await api.openWindow([kept], connected); return true })) dropTabs([id])
}

export async function disconnect(id: string): Promise<boolean> {
  if (await api.busyElsewhere(id).catch(() => false)) { toast('Another window has unsaved work on this connection. Finish it there first.'); return false }
  const tables = getState().tabs.filter((t) => t.connectionId === id)
  const risky = tables.filter((t) => t.type !== 'query' || getState().status[t.id]?.transaction)
  if (risky.length && !(await closeTabs(risky.map((t) => t.id)))) return false
  await attempt(() => api.disconnect(id))
  forgetConnection(id)
  return true
}

export async function removeProfile(profile: ProfileSummary): Promise<void> {
  const yes = await ask({
    title: `Remove ${profile.name}?`, confirm: 'Remove connection', danger: true,
    body: /[\\/]opened-files[\\/]/.test(profile.file ?? '') ? <p>This deletes the tables that were made from your files, with any changes you made to them here. The files themselves stay as they are.</p>
      : <p>This removes the saved connection and its password from this computer. The database itself is not touched.</p>,
  })
  if (!yes || !(await disconnect(profile.id))) return
  await attempt(() => api.removeProfile(profile.id))
  setState({ profiles: await api.listProfiles() })
}

/** Stops before statements that are destructive, and before any write to production. */
export async function confirmRun(script: string, profile: ProfileSummary, database?: string): Promise<boolean> {
  if (mustAsk(profile.id) && splitStatements(script, profile.engine).some((s) => judge(s.sql, profile.engine).effect !== 'read')) {
    setState({ rehearsing: { connection: profile.id, database: database ?? '', sql: script } })
    return false
  }
  if (profile.readOnly) return true
  const judged = splitStatements(script, profile.engine).map((s) => {
    const { dangers, ...rest } = judge(s.sql, profile.engine)
    const mistakes = rest.effect === 'write' ? reviewSql(s.sql, profile.engine, { main: '', schemas: [], tables: [], routines: [] }).filter((f) => f.level === 'wrong' && !dangers.includes(f.why)).map((f) => `${f.title}. ${f.why}`) : []
    return { ...rest, dangers: [...dangers, ...mistakes], sql: s.sql }
  })
  const production = profile.environment === 'production'
  const risky = judged.filter((j) => j.dangers.length > 0 || (production && !['read', 'transaction', 'session'].includes(j.effect)))
  if (!risky.length) return true
  const destructive = risky.some((j) => j.dangers.length > 0)
  const other = canRehearse(script, profile) && database !== undefined
  const answer = await ask({
    ...(other ? { other: 'Rehearse first' } : {}),
    title: production ? `Run this on production?` : 'Run this statement?',
    confirm: 'Run it', danger: true, width: 560,
    ...(production && destructive ? { typeToConfirm: profile.name } : {}),
    body: (
      <>
        <p>{production ? <><strong>{profile.name}</strong> is marked as production.</> : <>This runs on <strong>{profile.name}</strong>.</>}</p>
        <div className="risk-list">
          {risky.slice(0, 8).map((j, i) => (
            <div key={i}>
              <Sql engine={profile.engine} text={j.sql.slice(0, 400)} />
              {j.dangers.map((d) => <p key={d} className="risk">{d}</p>)}
              {database !== undefined && judged.length === 1 && <AffectsOf connection={profile.id} database={database} sql={j.sql} />}
            </div>
          ))}
          {risky.length > 8 && <p>And {risky.length - 8} more.</p>}
        </div>
      </>
    ),
  })
  if (answer?.other) {
    setState({ rehearsing: { connection: profile.id, database: database!, sql: script } })
    return false
  }
  return answer !== null
}

/** Whether every statement is a change of rows that can be taken back, or only reads. */
export const canRehearse = (script: string, { engine, readOnly }: Pick<ProfileSummary, 'engine' | 'readOnly'>): boolean => !readOnly && rehearsable(script, engine)

export function keepEditsFirst(connectionId: string, schema: string, table: string): boolean {
  if (!hasTableEdits(connectionId, schema, table)) return false
  toast(`Save or discard your row changes in ${table} first.`, 'bad')
  return true
}

/** Renames, empties or drops a table or view, after asking. */
export async function changeObject(action: 'rename' | 'empty' | 'drop', profile: ProfileSummary, database: string, schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>): Promise<void> {
  if (isRelation(object.kind) && keepEditsFirst(profile.id, schema, object.name)) return
  const { engine } = profile
  const relation = isRelation(object.kind)
  const name = qualified(schema, object.name, engine)
  const kind = object.kind.toUpperCase()
  if (action === 'rename' && engine === 'mssql' && object.kind !== 'table') return toast('SQL Server keeps the old name in the text of a renamed view. Create it again with the new name.', 'bad')
  if (action === 'rename' && engine === 'sqlite' && object.kind !== 'table') return toast('SQLite cannot rename a view. Create it again with the new name.', 'bad')
  if (action === 'rename' && engine === 'oracle' && object.kind !== 'table') return toast('Oracle cannot rename a view of any schema. Create it again with the new name.', 'bad')
  const mongo = engine === 'mongodb'
  if (action === 'rename' && mongo && object.kind !== 'table') return toast('MongoDB cannot rename a view. Create it again with the new name.', 'bad')
  const elastic = engine === 'elastic'
  const [table, row] = mongo || engine === 'firestore' ? ['collection', 'document'] : engine === 'kafka' ? ['topic', 'message'] : engine === 'qdrant' ? ['collection', 'point'] : elastic ? ['index', 'document'] : engine === 'neo4j' ? (schema === RELATIONSHIPS ? ['type', 'relationship'] : ['label', 'node']) : engine === 'couch' ? ['database', 'document'] : engine === 'influx' ? ['measurement', 'point'] : engine === 'cosmos' ? ['container', 'item'] : ['table', engine === 'dynamo' ? 'item' : 'row']
  const said = object.kind === 'table' ? table : elastic ? 'alias' : object.kind
  let sql: string
  let next: string | null = object.name
  if (action === 'rename') {
    const answer = await ask({ title: `Rename ${object.name}`, confirm: 'Rename', input: { label: 'New name', value: object.name }, body: <p className="muted">Queries and apps that use the old name will stop working.</p> })
    next = answer?.text.trim() ?? ''
    if (engine === 'oracle') next = oracleWord(next)
    if (!next || next === object.name) return
    sql = mongo ? `${mongoCollection(object.name)}.renameCollection(${JSON.stringify(next)})` : engine === 'mysql' || engine === 'clickhouse' ? `RENAME TABLE ${name} TO ${qualified(schema, next, engine)}` : engine === 'mssql' ? renameSql(name, next) : `ALTER ${kind} ${name} RENAME TO ${quoteIdent(next, engine)}`
  } else {
    const drop = action === 'drop'
    const production = profile.environment === 'production'
    const yes = await ask({
      title: drop ? `${engine === 'neo4j' ? 'Delete' : 'Drop'} ${object.name}?` : `Empty ${object.name}?`, danger: true, confirm: drop && engine !== 'neo4j' ? `Drop ${said}` : `Delete every ${row}`,
      ...(production || object.kind === 'table' ? { typeToConfirm: object.name } : {}),
      body: <p>{drop ? (object.kind === 'table' ? engine === 'neo4j' ? `This deletes every ${row} with this ${table}${row === 'node' ? ', and the relationships of those nodes' : ''}.` : `This deletes the ${table} and every ${row} in it.` : `This deletes the ${said}. ${relation ? `The ${elastic ? 'indices behind it' : `${table}s it reads`} are` : 'Tables and rows are'} not touched.`) : `This deletes every ${row} and keeps the ${table}.`} It runs on <strong>{profile.name}</strong>{production && ', which is marked as production'}, and cannot be undone.</p>,
    })
    if (!yes) return
    sql = drop ? dropSql(engine, schema, object) : mongo ? `${mongoCollection(object.name)}.deleteMany({})` : elastic ? `POST ${definitionPath(object.name)}/_delete_by_query?refresh=true&conflicts=proceed\n{ "query": { "match_all": {} } }` : engine === 'qdrant' ? `POST ${qdrantPath(object.name)}/points/delete?wait=true\n{ "filter": {} }` : engine === 'sqlite' || engine === 'influx' || engine === 'kafka' ? `DELETE FROM ${name}` : `TRUNCATE TABLE ${name}`
    if (drop) next = null
  }
  const done = await attempt(async () => { await api.applySchema(profile.id, database, [sql]); return true })
  if (!done) return
  toast(action === 'rename' ? `Renamed to ${next}` : action === 'drop' ? `${engine === 'neo4j' ? 'Deleted' : 'Dropped'} ${object.name}` : `Emptied ${object.name}`, 'good')
  if (relation) await tableChanged(profile.id, database, schema, object.name, next)
  else await attempt(() => loadObjects(profile.id, database, schema, true))
}

export async function openFile(): Promise<void> {
  const file = await attempt(() => api.openSql())
  if (file) newQuery({ title: file.path.split(/[\\/]/).at(-1)!, sql: file.content, filePath: file.path })
}

/** Opens data files as tables that can be queried. Gives the connection that they became. */
export async function queryFiles(show = true): Promise<string | undefined> {
  const jobId = crypto.randomUUID()
  const reading = new AbortController()
  let shown = false
  const stop = window.bridge.onExportProgress((p) => {
    if (p.jobId !== jobId || shown) return
    shown = true
    void ask({ title: 'Reading the files', confirm: 'Stop', signal: reading.signal, body: <p>Large files take a while. Your files are only read, and stay as they are.</p> })
      .then(() => { if (!reading.signal.aborted) void api.cancelExport(jobId) })
  })
  try {
    const opened = await api.queryFiles(jobId)
    if (!opened) return
    const profiles = await api.listProfiles()
    setState({ profiles })
    if (!(await connect(opened.profile.id))) return
    const [first] = opened.tables
    if (show) openTable(opened.profile.id, '', 'main', first!.name)
    toast(opened.tables.length === 1 ? `Opened ${formatCount(first!.rows)} ${first!.rows === 1 ? 'row' : 'rows'}` : `Opened ${opened.tables.length} tables`, 'good')
    for (const p of opened.problems) toast(`${p.file}: ${p.message}`, 'bad')
    return opened.profile.id
  } catch (error) {
    toast(errorInfo(error).message, 'bad')
  } finally {
    stop()
    reading.abort()
  }
}

export const cellText = (cell: Cell | undefined): string => (cell === null || cell === undefined ? '' : isClipped(cell) ? cell.preview : cell)
export const hasClipped = (set: ResultSet): boolean => set.rows.some((r) => r.some(isClipped))

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = -1
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}
export const formatDuration = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`)
export const formatCount = (n: number): string => n.toLocaleString('en-US')
