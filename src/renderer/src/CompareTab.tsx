import { useEffect, useState, type ReactElement } from 'react'
import { compareSchemas, migrationScript, type TableDiff } from '../../shared/compare'
import { hasSchemas, isRelational, type DbErrorInfo, type ServerInfo } from '../../shared/types'
import { connect, formatCount } from './actions'
import { useCommands } from './commands'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { attempt, catalogDatabase, newQuery, useApp, type CompareTab as Tab } from './state'

export interface Side { connectionId: string; database: string; schema: string }
const STATUS = { missing: 'Missing', different: 'Different', extra: 'Extra' }

/** Compares the tables of two databases, and writes the SQL that makes one like the other. */
export function CompareTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const [source, setSource] = useState<Side>({ connectionId: tab.connectionId, database: tab.database, schema: tab.schema })
  const [target, setTarget] = useState<Side>({ connectionId: tab.connectionId, database: '', schema: '' })
  const [found, setFound] = useState<{ diffs: TableDiff[]; same: number; code: number; flavor: ServerInfo['flavor']; target: Side } | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const engine = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId)?.engine)
  const targetName = useApp((s) => s.profiles.find((p) => p.id === target.connectionId)?.name)
  const things = engine === 'oracle' ? 'schemas' : 'databases'

  const id = (d: TableDiff): string => `${d.kind}/${d.name}`
  const ready = source.schema !== '' && target.schema !== '' && JSON.stringify(source) !== JSON.stringify(target)
  const reset = (): void => { setFound(null); setError(null) }
  const compare = async (): Promise<void> => {
    setBusy(true)
    reset()
    try {
      const read = (s: Side) => api.shape(s.connectionId, catalogDatabase(s.connectionId, s.database), s.schema)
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
  useCommands({ refresh: () => { if (ready && !busy) void compare() } }, active)

  const picked = found?.diffs.filter((d) => chosen.has(id(d)) && migrationScript([d], '', found.flavor) !== migrationScript([], '', found.flavor)) ?? []
  const open = (): void => {
    if (!found) return
    newQuery({ title: `Update ${found.target.schema}`, connectionId: found.target.connectionId, database: found.target.database, whole: true, sql: migrationScript(picked, found.target.schema, found.flavor) })
  }
  const toggle = (d: TableDiff): void => setChosen((s) => { const next = new Set(s); if (!next.delete(id(d))) next.add(id(d)); return next })
  const counted = (n: number, word: string): string => `${formatCount(n)} ${word}${n === 1 ? '' : 's'}`

  return (
    <div className="tab-body">
      <div className="compare-sides">
        <div className="compare-pair">
          <SidePicker label="Make this" side={target} engine={engine} busy={busy} onChange={(s) => { setTarget(s); reset() }} />
          <SidePicker label="like this" side={source} engine={engine} busy={busy} onChange={(s) => { setSource(s); reset() }} />
        </div>
        <button disabled={busy} onClick={() => { setSource(target); setTarget(source); reset() }}>Swap</button>
        <button className="primary" disabled={!ready || busy} onClick={() => void compare()}>{busy ? 'Comparing' : 'Compare'}</button>
      </div>
      {error && <ErrorPanel error={error} />}
      {!found ? !error && <p className="empty">{busy ? `Reading both ${things}` : `Choose two ${things}. Tables, views, routines and triggers are compared, not rows. Nothing changes until you run the SQL.`}</p>
        : !found.diffs.length ? <p className="empty">They are the same. {counted(found.same, 'table')} and {formatCount(found.code)} views, routines and triggers compared.</p> : (
          <>
            <div className="differences">
              {found.diffs.map((d) => (
                <label key={id(d)}>
                  <input type="checkbox" checked={chosen.has(id(d))} onChange={() => toggle(d)} />
                  <div>
                    <strong>{d.name}</strong>{d.kind !== 'table' && <span className="muted"> {d.kind}</span>} <span className={d.status === 'extra' ? 'bad' : d.status === 'missing' ? 'good' : 'warn'}>{STATUS[d.status]}</span>
                    {d.loses && <span className="bad small"> {d.kind !== 'table' ? 'Including it drops it' : d.status === 'extra' ? 'Including it drops the table and its rows' : 'Including it drops a column and its values'}</span>}
                    {d.notes.length > 0 && <ul>{d.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
                  </div>
                </label>
              ))}
            </div>
            <footer className="toolbar statusbar">
              <span>{counted(found.diffs.length, 'difference')}, {counted(found.same, 'table')} the same</span>
              <span className="grow" />
              <button className="primary" disabled={!picked.length} onClick={open}>Write SQL for {targetName}, {formatCount(picked.length)} chosen</button>
            </footer>
          </>
        )}
    </div>
  )
}

/** Without `engine`, every connection can be chosen. */
export function SidePicker({ label, side, engine: only, busy, onChange }: { label: string; side: Side; engine?: string | undefined; busy: boolean; onChange: (side: Side) => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const info = useApp((s) => s.connected[side.connectionId])
  const [schemas, setSchemas] = useState<string[]>([])
  const engine = profiles.find((p) => p.id === side.connectionId)?.engine
  const schemed = Boolean(engine && hasSchemas(engine))
  useEffect(() => {
    setSchemas([])
    if (!schemed || !side.database || !info) return
    let current = true
    void attempt(() => api.info(side.connectionId, side.database)).then((i) => { if (current && i) setSchemas(i.schemas) })
    return () => { current = false }
  }, [side.connectionId, side.database, Boolean(info)])
  // With only one database there is nothing to choose.
  const single = schemed && !side.database && info?.databases.length === 1 ? info.databases[0]! : null
  useEffect(() => { if (single !== null) onChange({ ...side, database: single }) }, [single])
  const select = (name: string, value: string, options: [string, string][], set: (v: string) => void): ReactElement => (
    <select aria-label={`${label}: ${name}`} value={value} disabled={busy} onChange={(e) => set(e.target.value)}>
      {!options.some(([v]) => v === value) && <option value={value}>{value || `Choose a ${name}`}</option>}
      {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
    </select>
  )
  return (
    <div className="side">
      <span className="muted">{label}</span>
      {select('connection', side.connectionId, profiles.filter((p) => (only ? p.engine === only : isRelational(p.engine))).map((p) => [p.id, p.name]), (id) => void connect(id).then((ok) => { if (ok) onChange({ connectionId: id, database: '', schema: '' }) }))}
      {select('database', side.database, (info?.databases ?? []).map((d) => [d, d]), (d) => onChange({ ...side, database: d, schema: schemed ? '' : d }))}
      {schemed && select('schema', side.schema, schemas.map((x) => [x, x]), (x) => onChange({ ...side, schema: x }))}
    </div>
  )
}
