import { useEffect, useState, type ReactElement } from 'react'
import { asNews, compareSchemas, migrationScript, type KeptShape, type SchemaShape, type TableDiff } from '../../shared/compare'
import { canCompare, hasSchemas, isFile, type DbErrorInfo, type ServerInfo } from '../../shared/types'
import { connect, formatCount } from './actions'
import { useCommands } from './commands'
import { ask } from './dialogs'
import { NewMigration } from './MigrationsTab'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { attempt, catalogDatabase, newQuery, openMigrations, openSince, placeName, toast, useApp, type CompareTab as Tab } from './state'

export interface Side { connectionId: string; database: string; schema: string; /** A kept structure, rather than what is there now. */ kept?: string }
const STATUS = { missing: 'Missing', different: 'Different', extra: 'Extra' }
const NEWS = { missing: 'New', different: 'Changed', extra: 'Gone' }
const moment = (at: number): string => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
const keptName = (k: KeptShape): string => (k.name ? `${k.name}, ${moment(k.at)}` : moment(k.at))
const isOf = (k: KeptShape, s: Side): boolean => k.connectionId === s.connectionId && k.database === s.database && k.schema === s.schema

/** Asks for a name and keeps what a schema looks like now. */
export async function keepStructure(side: Side): Promise<KeptShape | null> {
  const answer = await ask({
    title: `Keep the structure of ${placeName(side.connectionId, side.schema)}`, confirm: 'Keep', input: { label: 'Name (optional)', value: '' },
    body: <p className="muted">Keeps what its tables, views, routines and triggers look like now, on this computer and without any rows. Later you can see what changed since.</p>,
  })
  if (!answer) return null
  const kept = await attempt(() => api.keepShape(side.connectionId, side.database, side.schema, answer.text))
  if (kept) toast('Kept the structure', 'good', { label: 'See what changed', run: () => openSince(side.connectionId, side.database, side.schema) })
  return kept ?? null
}

/** Compares the tables of two databases, and writes the SQL that makes one like the other. */
export function CompareTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const [source, setSource] = useState<Side>({ connectionId: tab.connectionId, database: tab.database, schema: tab.schema })
  const [target, setTarget] = useState<Side>({ connectionId: tab.connectionId, database: '', schema: '', ...tab.against })
  const [found, setFound] = useState<{ diffs: TableDiff[]; same: number; code: number; flavor: ServerInfo['flavor']; target: Side } | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const profiles = useApp((s) => s.profiles)
  const engine = profiles.find((p) => p.id === tab.connectionId)?.engine
  const targetName = profiles.find((p) => p.id === target.connectionId)?.name
  const [kept, setKept] = useState<KeptShape[]>([])
  const load = async (): Promise<KeptShape[]> => { const all = (await attempt(() => api.keptShapes())) ?? []; setKept(all); return all }
  useEffect(() => { void load().then((all) => {
    const newest = tab.since && all.find((k) => isOf(k, source))
    if (!newest) return
    const since = { ...source, kept: newest.id }
    setTarget(since)
    void compare(source, since)
  }) }, [])
  const things = engine === 'oracle' ? 'schemas' : isFile(engine) ? 'files' : 'databases'
  const called = (s: { connectionId: string; schema: string }): string => placeName(s.connectionId, s.schema)

  const id = (d: TableDiff): string => `${d.kind}/${d.name}`
  const ready = source.schema !== '' && target.schema !== '' && JSON.stringify(source) !== JSON.stringify(target)
  const reset = (): void => { setFound(null); setError(null) }
  const compare = async (source: Side, target: Side): Promise<void> => {
    setBusy(true)
    reset()
    try {
      const read = (s: Side): Promise<SchemaShape> => s.kept ? api.keptShape(s.kept) : api.shape(s.connectionId, catalogDatabase(s.connectionId, s.database), s.schema)
      const [a, b] = await Promise.all([read(source), read(target)])
      if (a.flavor !== b.flavor) throw new Error(`${a.flavor} and ${b.flavor} write their tables differently, so they cannot be compared.`)
      const diffs = compareSchemas(a, b)
      const names = new Set(diffs.filter((d) => d.kind === 'table').map((d) => d.name))
      setFound({ diffs, same: a.tables.filter((t) => !names.has(t.name)).length, code: a.code?.length ?? 0, flavor: a.flavor, target })
      setChosen(new Set(diffs.filter((d) => !d.loses).map(id)))
    } catch (e) {
      setError(errorInfo(e))
    } finally {
      setBusy(false)
    }
  }
  useCommands({ refresh: () => { if (ready && !busy) void compare(source, target) } }, active)

  const picked = found?.diffs.filter((d) => chosen.has(id(d)) && migrationScript([d], '', found.flavor) !== migrationScript([], '', found.flavor)) ?? []
  /** The older one cannot be changed, so its script is for another database that still looks like it. */
  const news = Boolean(found?.target.kept)
  const open = async (): Promise<void> => {
    if (!found) return
    if (news) {
      const path = await attempt(() => api.saveText(`${called(found.target).replace(/[\\/:*?"<>|]+/g, '-')}-changes.${engine === 'mongodb' ? 'js' : 'sql'}`, migrationScript(picked, found.target.schema, found.flavor)))
      if (path) toast(`Saved ${path}`, 'good')
      return
    }
    newQuery({ title: `Update ${called(found.target)}`, connectionId: found.target.connectionId, database: found.target.database, whole: true, sql: migrationScript(picked, found.target.schema, found.flavor) })
  }
  /** The database that the script is for, or that has the changes already, when its migrations are in a folder. */
  const [folder, setFolder] = useState(false)
  const [adding, setAdding] = useState(false)
  const home = found?.target
  useEffect(() => {
    setFolder(false)
    if (home) void api.migrationFolder(home.connectionId, catalogDatabase(home.connectionId, home.database), home.schema).then((f) => setFolder(f !== null), () => {})
  }, [home])
  const toggle = (d: TableDiff): void => setChosen((s) => { const next = new Set(s); if (!next.delete(id(d))) next.add(id(d)); return next })
  const choose = (set: (s: Side) => void) => (s: Side): void => { set(s); reset() }
  const keep = async (): Promise<void> => {
    const made = await keepStructure(source)
    if (!made) return
    await load()
    choose(setTarget)({ connectionId: source.connectionId, database: source.database, schema: source.schema, kept: made.id })
  }
  const forget = async (k: KeptShape): Promise<void> => {
    if (!await ask({ title: 'Delete this kept structure?', confirm: 'Delete', danger: true, body: <p>{keptName(k)} of {called(k)} is deleted from this computer. The database stays as it is.</p> })) return
    await attempt(() => api.removeKeptShape(k.id))
    await load()
    for (const [side, set] of [[source, setSource], [target, setTarget]] as const) if (side.kept === k.id) choose(set)({ connectionId: side.connectionId, database: side.database, schema: side.schema })
  }
  const none = tab.since && !target.kept && !kept.some((k) => isOf(k, source))
  const counted = (n: number, word: string): string => `${formatCount(n)} ${word}${n === 1 ? '' : 's'}`

  return (
    <div className="tab-body">
      <div className="compare-sides">
        <div className="compare-pair">
          <SidePicker label={target.kept ? 'Since' : 'Make this'} side={target} engine={engine} busy={busy} kept={kept} onForget={forget} onChange={choose(setTarget)} />
          <SidePicker label={target.kept ? 'Until' : 'like this'} side={source} engine={engine} busy={busy} kept={kept} onForget={forget} onChange={choose(setSource)} />
        </div>
        <button disabled={busy} onClick={() => { setSource(target); setTarget(source); reset() }}>Swap</button>
        <button className="primary" disabled={!ready || busy} onClick={() => void compare(source, target)}>{busy ? 'Comparing' : 'Compare'}</button>
      </div>
      {error && <ErrorPanel error={error} />}
      {none && !found ? !error && <div className="empty"><p>Nothing is kept of {called(source)} yet. Keep its structure now, and later you can see here what changed since.</p><button className="primary" onClick={() => void keep()}>Keep this structure…</button></div>
        : !found ? !error && <p className="empty">{busy ? `Reading both ${things}` : target.kept ? `Press Compare to see what changed.` : `Choose two ${things}. ${engine === 'mongodb' ? 'Collections with their options and indexes, and views are compared, not documents. Nothing changes until you run the commands.' : 'Tables, views, routines and triggers are compared, not rows. Nothing changes until you run the SQL.'}`}</p>
        : !found.diffs.length ? <p className="empty">{news ? 'Nothing changed.' : 'They are the same.'} {engine === 'mongodb' ? `${counted(found.same, 'collection')} and ${counted(found.code, 'view')}` : <>{counted(found.same, 'table')} and {found.code === 1 ? '1 view, routine or trigger' : `${formatCount(found.code)} views, routines and triggers`}</>} compared.</p> : (
          <>
            <div className="differences">
              {found.diffs.map((d) => (
                <label key={id(d)}>
                  <input type="checkbox" checked={chosen.has(id(d))} onChange={() => toggle(d)} />
                  <div>
                    <strong>{d.name}</strong>{d.kind !== 'table' && <span className="muted"> {d.kind}</span>} <span className={d.status === 'extra' ? 'bad' : d.status === 'missing' ? 'good' : 'warn'}>{(news ? NEWS : STATUS)[d.status]}</span>
                    {d.loses && <span className="bad small"> {d.kind !== 'table' ? 'Including it drops it' : d.status === 'extra' ? engine === 'mongodb' ? 'Including it drops the collection and its documents' : 'Including it drops the table and its rows' : 'Including it drops a column and its values'}</span>}
                    {d.notes.length > 0 && <ul>{d.notes.map((n, i) => <li key={i}>{news ? asNews(n) : n}</li>)}</ul>}
                  </div>
                </label>
              ))}
            </div>
            <footer className="toolbar statusbar">
              <span>{counted(found.diffs.length, news ? 'change' : 'difference')}, {counted(found.same, engine === 'mongodb' ? 'collection' : 'table')} the same</span>
              <span className="grow" />
              {folder && <button disabled={!picked.length} onClick={() => setAdding(true)}>Add to the migrations…</button>}
              <button className="primary" disabled={!picked.length} title={news ? 'SQL that makes the same changes to another database' : undefined} onClick={() => void open()}>{news ? 'Save as a migration' : engine === 'mongodb' ? `Write commands for ${targetName}` : `Write SQL for ${targetName}`}, {formatCount(picked.length)} chosen</button>
            </footer>
          </>
        )}
      {adding && home && (
        <NewMigration place={[home.connectionId, catalogDatabase(home.connectionId, home.database), home.schema]} up={migrationScript(picked, home.schema, found!.flavor)} ran={news} onClose={() => setAdding(false)}
          onDone={(name) => { setAdding(false); toast(`Wrote ${name}`, 'good', { label: 'Open', run: () => openMigrations(home.connectionId, home.database, home.schema) }) }} />
      )}
    </div>
  )
}

/** Without `engine`, every connection can be chosen. */
export function SidePicker({ label, side, engine: only, busy, kept, onForget, onChange }: { label: string; side: Side; engine?: string | undefined; busy: boolean; kept?: KeptShape[]; onForget?: (kept: KeptShape) => void; onChange: (side: Side) => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const info = useApp((s) => s.connected[side.connectionId])
  const [schemas, setSchemas] = useState<string[]>([])
  const engine = profiles.find((p) => p.id === side.connectionId)?.engine
  const own = kept?.filter((k) => isOf(k, side)) ?? []
  const older = own.find((k) => k.id === side.kept)
  const schemed = Boolean(engine && hasSchemas(engine))
  useEffect(() => {
    setSchemas([])
    if (!schemed || !side.database || !info) return
    let current = true
    void attempt(() => api.info(side.connectionId, side.database)).then((i) => {
      if (!current || !i) return
      setSchemas(i.schemas)
      if (!side.schema && i.schemas.length === 1) onChange({ ...side, schema: i.schemas[0]! })
    })
    return () => { current = false }
  }, [side.connectionId, side.database, Boolean(info)])
  // With only one database there is nothing to choose.
  const single = (schemed || engine === 'sqlite') && !side.database && info?.databases.length === 1 ? info.databases[0]! : null
  useEffect(() => { if (single !== null) onChange({ ...side, database: single, ...(schemed ? {} : { schema: single }) }) }, [single, side.connectionId])
  const select = (name: string, value: string, options: [string, string][], set: (v: string) => void): ReactElement => (
    <select aria-label={`${label}: ${name}`} value={value} disabled={busy} onChange={(e) => set(e.target.value)}>
      {!options.some(([v]) => v === value) && <option value={value}>{value || `Choose a ${name}`}</option>}
      {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
    </select>
  )
  return (
    <div className="side">
      <span className="muted">{label}</span>
      {select('connection', side.connectionId, profiles.filter((p) => (only ? p.engine === only : canCompare(p.engine))).map((p) => [p.id, p.name]), (id) => void connect(id).then((ok) => { if (ok) onChange({ connectionId: id, database: '', schema: '' }) }))}
      {!(isFile(engine) && info?.databases.length === 1) && select('database', side.database, (info?.databases ?? []).map((d) => [d, d]), (d) => onChange({ connectionId: side.connectionId, database: d, schema: schemed ? '' : d }))}
      {schemed && select('schema', side.schema, schemas.map((x) => [x, x]), (x) => onChange({ connectionId: side.connectionId, database: side.database, schema: x }))}
      {own.length > 0 && select('moment', side.kept ?? '', [['', 'As it is now'], ...own.map((k): [string, string] => [k.id, keptName(k)])], (id) => onChange({ connectionId: side.connectionId, database: side.database, schema: side.schema, ...(id ? { kept: id } : {}) }))}
      {older && <button disabled={busy} onClick={() => onForget?.(older)}>Delete…</button>}
    </div>
  )
}
