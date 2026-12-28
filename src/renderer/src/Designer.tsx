import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { remoteOf } from '../../shared/remoteSqlite'
import { alterTableSql, blankTable, canChangePrimary, COMMON_TYPES, createTableSql, draftFrom, draftId, draftProblem, newColumn, referenceActions, type CheckDraft, type ColumnDraft, type TableDraft } from '../../shared/ddl'
import { hasChecks } from '../../shared/checks'
import { oracleWord } from '../../shared/oracle'
import { hasSchemas, type DbErrorInfo, type Engine, type ProfileSummary, type TableDetail } from '../../shared/types'
import { confirmRun, formatCount } from './actions'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { Sql } from './Sql'
import { api, errorInfo } from './request'
import { catalogDatabase, toast } from './state'

export interface DesignTarget {
  profile: ProfileSummary
  database: string
  schema: string
  /** The table to change, or nothing to make a new one. */
  detail?: TableDetail
  /** The table is only drawn in the diagram, and made later with the others. */
  drawing?: { draft: TableDraft | null; tables: Record<string, string[]>; problem: (draft: TableDraft) => string | null; onKeep: (draft: TableDraft) => void }
}

/** Creates a table, or changes one. Every change is shown as SQL before it runs. */
export function Designer({ target, onDone, onClose }: { target: DesignTarget; onDone: (name: string) => void; onClose: () => void }): ReactElement {
  const { profile, database, schema, detail, drawing } = target
  const { engine } = profile
  const sqlite = engine === 'sqlite'
  const click = engine === 'clickhouse'
  const duck = engine === 'duckdb'
  const big = engine === 'bigquery'
  const snow = engine === 'snowflake'
  const trino = engine === 'trino'
  const bricks = engine === 'databricks'
  const red = engine === 'redshift'
  const spanner = engine === 'spanner'
  const [before, setBefore] = useState<TableDraft | null>(null)
  const [draft, setDraft] = useState<TableDraft | null>(() => (detail ? null : drawing?.draft ?? blankTable(engine)))
  const [tables, setTables] = useState<Record<string, string[]>>(drawing?.tables ?? {})
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const catalog = catalogDatabase(profile.id, database)
    api.columns(profile.id, catalog, schema).then((all) => setTables({ ...all, ...drawing?.tables }), () => {}) // Only fills the lists of tables to point at.
    if (!detail) return
    const source = engine === 'mysql' || (sqlite && !remoteOf(profile.file)) ? api.definition(profile.id, catalog, schema, { name: detail.name, kind: 'table' }) : Promise.resolve('')
    source.then((sql) => {
      const read = draftFrom(detail, engine, sql)
      setBefore(read)
      setDraft(read)
    }, (e: unknown) => setError(errorInfo(e)))
  }, [])

  const problem = draft && (draftProblem(draft) ?? drawing?.problem(draft) ?? null)
  const statements = useMemo(() => {
    if (!draft || problem) return []
    return before ? alterTableSql(schema, before, draft, engine) : createTableSql(schema, draft, engine)
  }, [draft, before, problem, schema, engine])

  const change = (part: Partial<TableDraft>): void => { setError(null); setDraft((d) => d && { ...d, ...part }) }
  const setColumn = (column: ColumnDraft, part: Partial<ColumnDraft>): void => {
    if (!draft) return
    const renamed = part.name !== undefined && column.name ? (names: string[]) => names.map((n) => (n === column.name ? part.name! : n)) : (names: string[]) => names
    change({
      columns: draft.columns.map((c) => (c.id === column.id ? { ...c, ...part } : c)),
      indexes: draft.indexes.map((i) => ({ ...i, columns: renamed(i.columns) })),
      keys: draft.keys.map((k) => ({ ...k, columns: renamed(k.columns) })),
    })
  }
  const removeColumn = (column: ColumnDraft): void => {
    if (!draft) return
    change({
      columns: draft.columns.filter((c) => c.id !== column.id),
      indexes: draft.indexes.map((i) => (i.from ? i : { ...i, columns: i.columns.filter((n) => n !== column.name) })),
      keys: draft.keys.map((k) => (k.from ? k : { ...k, columns: k.columns.filter((n) => n !== column.name) })),
    })
  }

  const save = async (): Promise<void> => {
    // An index that DuckDB has to make again after a change is not lost.
    const remade = (sql: string): boolean => {
      // SQLite makes a table again to change it, and its rows go along.
      if (sqlite && /^DROP TABLE /.test(sql) && statements.some((s) => s.endsWith(` RENAME TO ${sql.slice('DROP TABLE '.length)}`))) return true
      const name = duck && /^DROP INDEX .*\.("(?:[^"]|"")*")$/.exec(sql)?.[1]
      return !!name && statements.some((s) => /^CREATE (?:UNIQUE )?INDEX /.test(s) && s.includes(`INDEX ${name} ON`))
    }
    if (!draft || !statements.length || !(await confirmRun(statements.filter((s) => !remade(s)).map((s) => `${s};`).join('\n'), profile))) return
    setSaving(true)
    setError(null)
    try {
      await api.applySchema(profile.id, database, statements)
      toast(detail ? 'Table changed' : 'Table created', 'good')
      onDone(engine === 'oracle' && draft.name.trim() !== detail?.name ? oracleWord(draft.name.trim()) : draft.name.trim())
    } catch (e) {
      setError(errorInfo(e))
      setSaving(false)
    }
  }
  const close = async (): Promise<void> => {
    if (saving) return
    const touched = drawing?.draft ? draft !== drawing.draft : detail ? statements.length > 0 || problem : draft?.name.trim()
    if (touched && !(await ask({ title: 'Close without saving?', body: <p>Your changes to this table have not been saved.</p>, confirm: 'Close anyway', danger: true }))) return
    onClose()
  }

  const names = draft?.columns.map((c) => c.name.trim()).filter(Boolean) ?? []
  return (
    <Modal title={detail ? `Change ${detail.name}` : drawing ? 'Draw a table' : `New table in ${schema}`} width={980} onClose={() => void close()} footer={
      <>
        {problem && <span className="muted">{problem}</span>}
        <span className="grow" />
        <button disabled={saving} onClick={() => void close()}>Cancel</button>
        <button className={profile.environment === 'production' && !drawing ? 'danger' : 'primary'} disabled={saving || !statements.length} onClick={() => { if (drawing) drawing.onKeep(draft!); else void save() }}>{detail ? 'Save changes' : drawing ? 'Keep in the diagram' : 'Create table'}</button>
      </>
    }>
      {!draft ? (error ? <ErrorPanel error={error} /> : <p className="empty">Loading</p>) : (
        <fieldset className="designer" disabled={saving}>
          <datalist id="column-types">{COMMON_TYPES[engine].map((t) => <option key={t} value={t} />)}</datalist>
          <label className="field table-name"><span>Table name</span><input autoFocus={!detail} value={draft.name} onChange={(e) => change({ name: e.target.value })} /></label>

          <h3>Columns</h3>
          <div className="draft-grid columns" role="table" aria-label="Columns">
            <div role="row" className="head"><span>Name</span><span>Type</span><span>Key</span><span>Null</span><span title="The server numbers new rows by itself">Auto</span><span>Default</span><span>Comment</span><span /></div>
            {draft.columns.map((c, i) => (
              <div role="row" key={c.id} data-new={detail && !c.from ? '' : undefined} title={c.locked && `${c.locked} Only its name can be changed here.`}>
                <input aria-label={`Name of column ${i + 1}`} value={c.name} placeholder="Name" onChange={(e) => setColumn(c, { name: e.target.value })} />
                <input aria-label={`Type of column ${i + 1}`} className="mono" list="column-types" value={c.type} disabled={!!c.locked} onChange={(e) => setColumn(c, { type: e.target.value })} />
                <input aria-label={`Column ${i + 1} is in the primary key`} type="checkbox" checked={c.primaryKey} disabled={(!!before && !canChangePrimary(engine, before)) || (!!detail && (!!c.locked || click)) || trino} title={trino ? 'Trino has no keys' : duck && before?.primary ? 'DuckDB can only give a primary key to a table that has none' : undefined} onChange={(e) => setColumn(c, { primaryKey: e.target.checked, ...(e.target.checked ? { nullable: false } : {}) })} />
                <input aria-label={`Column ${i + 1} can be empty`} type="checkbox" checked={c.nullable} disabled={!!c.locked || c.primaryKey || ((big || trino) && before?.columns.find((b) => b.from === c.from)?.nullable === true && !!c.from)} title={(big || trino) && c.from ? `${big ? 'BigQuery' : 'Trino'} cannot make a column required once the table exists` : undefined} onChange={(e) => setColumn(c, { nullable: e.target.checked })} />
                <input aria-label={`Column ${i + 1} is numbered automatically`} type="checkbox" checked={c.autoIncrement} disabled={!!c.locked || click || big || trino || ((hasSchemas(engine) || spanner) && !!c.from) || (sqlite && (!!detail || !c.primaryKey))} onChange={(e) => setColumn(c, { autoIncrement: e.target.checked, ...(e.target.checked ? { default: '', nullable: false } : {}) })} />
                <input aria-label={`Default of column ${i + 1}`} className="mono" value={c.default} placeholder="None" disabled={!!c.locked || (c.autoIncrement && !c.default)} onChange={(e) => setColumn(c, { default: e.target.value })} />
                <input aria-label={`Comment on column ${i + 1}`} value={c.comment} disabled={!!c.locked || sqlite || spanner} title={spanner ? 'Spanner has no comments on columns' : sqlite ? 'SQLite has no comments on columns' : undefined} onChange={(e) => setColumn(c, { comment: e.target.value })} />
                <button className="icon-button" aria-label={`Remove column ${c.name || i + 1}`} onClick={() => removeColumn(c)}><Icon name="trash" /></button>
              </div>
            ))}
          </div>
          <button className="quiet add" onClick={() => change({ columns: [...draft.columns, newColumn(engine)] })}><Icon name="plus" size={13} />Add column</button>
          {sqlite && detail && (before?.source === undefined ? <p className="muted small">SQLite can add, rename and remove columns, but cannot change the type or default of one that exists.</p> : statements.some((s) => s.startsWith('PRAGMA legacy')) && <p className="muted small">SQLite cannot change this in a table that exists, so the table is made again with all its rows, indexes and triggers. All of it happens, or nothing.</p>)}
          <p className="muted small">A default is written as SQL, so put quotes around text: 'new'.</p>

          {click && <p className="muted small">The key is the order that the rows are stored in. Searching by its first column is fast. It does not have to be unique, and stays as it is once the table exists.</p>}

          {(big || snow || red || bricks) && <p className="muted small">{big ? 'BigQuery' : red ? 'Redshift' : bricks ? 'Databricks' : 'Snowflake'} has no indexes, and does not check that the values of a key are unique. It only uses a key to plan its queries.</p>}
          {trino && <p className="muted small">Trino has no keys or indexes of its own. What a table can have depends on where its catalog keeps it.</p>}
          {!click && !big && !snow && !red && !bricks && !trino && <><h3>Indexes</h3>
          {draft.indexes.map((x, i) => {
            const set = (part: Partial<typeof x>): void => change({ indexes: draft.indexes.map((y) => (y.id === x.id ? { ...y, ...part } : y)) })
            return (
              <div key={x.id} className="draft-line">
                <input aria-label={`Name of index ${i + 1}`} value={x.name} placeholder="Name (optional)" disabled={!!x.from} onChange={(e) => set({ name: e.target.value })} />
                <span className="chips">
                  {x.columns.map((n) => <span key={n} className="chip mono">{n}{!x.from && <button className="icon-button" aria-label={`Leave ${n} out`} onClick={() => set({ columns: x.columns.filter((m) => m !== n) })}><Icon name="close" size={10} /></button>}</span>)}
                  {!x.from && (
                    <select aria-label={`Add a column to index ${i + 1}`} value="" onChange={(e) => set({ columns: [...x.columns, e.target.value] })}>
                      <option value="">Add column</option>
                      {names.filter((n) => !x.columns.includes(n)).map((n) => <option key={n}>{n}</option>)}
                    </select>
                  )}
                </span>
                <label className="check"><input type="checkbox" checked={x.unique} disabled={!!x.from} onChange={(e) => set({ unique: e.target.checked })} />Unique</label>
                <button className="icon-button" aria-label={`Remove index ${x.name || i + 1}`} disabled={(sqlite || duck) && x.constraint} onClick={() => change({ indexes: draft.indexes.filter((y) => y.id !== x.id) })}><Icon name="trash" /></button>
              </div>
            )
          })}
          <button className="quiet add" onClick={() => change({ indexes: [...draft.indexes, { id: draftId(), from: null, name: '', columns: [], unique: false }] })}><Icon name="plus" size={13} />Add index</button>

          <h3>Foreign keys</h3>
          {draft.keys.map((k, i) => {
            const set = (part: Partial<typeof k>): void => change({ keys: draft.keys.map((y) => (y.id === k.id ? { ...y, ...part } : y)) })
            return (
              <div key={k.id} className="draft-line">
                {k.from ? <span className="grow"><span className="mono">{k.columns.join(', ')}</span> points at <span className="mono">{k.refTable} ({k.refColumns.join(', ')})</span></span> : (
                  <>
                    <select aria-label={`Column of foreign key ${i + 1}`} value={k.columns[0] ?? ''} onChange={(e) => set({ columns: [e.target.value] })}>
                      <option value="" disabled>Column</option>
                      {names.map((n) => <option key={n}>{n}</option>)}
                    </select>
                    <span className="muted">points at</span>
                    <select aria-label={`Table for foreign key ${i + 1}`} value={k.refTable} onChange={(e) => set({ refTable: e.target.value, refColumns: [tables[e.target.value]?.includes('id') ? 'id' : (tables[e.target.value]?.[0] ?? '')] })}>
                      <option value="" disabled>Table</option>
                      {Object.keys(tables).map((t) => <option key={t}>{t}</option>)}
                    </select>
                    <select aria-label={`Target column of foreign key ${i + 1}`} value={k.refColumns[0] ?? ''} onChange={(e) => set({ refColumns: [e.target.value] })}>
                      <option value="" disabled>Column</option>
                      {(tables[k.refTable] ?? []).map((n) => <option key={n}>{n}</option>)}
                    </select>
                    <span className="grow" />
                  </>
                )}
                <label className="inline">When its row is deleted
                  <select value={k.onDelete || 'NO ACTION'} disabled={!!k.from} onChange={(e) => set({ onDelete: e.target.value })}>
                    {[...new Set([...referenceActions(engine), k.onDelete || 'NO ACTION'])].map((a) => <option key={a} value={a}>{a.toLowerCase().replace(/^./, (x) => x.toUpperCase()).replace('null', 'NULL')}</option>)}
                  </select>
                </label>
                <button className="icon-button" aria-label={`Remove foreign key ${i + 1}`} disabled={((sqlite && before?.source === undefined) || duck) && !!k.from} onClick={() => change({ keys: draft.keys.filter((y) => y.id !== k.id) })}><Icon name="trash" /></button>
              </div>
            )
          })}
          <button className="quiet add" disabled={((sqlite && before?.source === undefined) || duck) && !!detail} title={((sqlite && before?.source === undefined) || duck) && detail ? 'This kind of database only takes foreign keys when a table is created' : undefined} onClick={() => change({ keys: [...draft.keys, { id: draftId(), from: null, name: '', columns: [], refSchema: schema, refTable: '', refColumns: [], onDelete: 'NO ACTION' }] })}><Icon name="plus" size={13} />Add foreign key</button></>}

          {hasChecks(engine) && <><h3>Check constraints</h3>
          {(draft.checks ?? []).map((c, i) => <CheckLine key={c.id} check={c} nr={i + 1} engine={engine}
            count={detail ? (rule) => api.count(profile.id, `design-${detail.name}`, catalogDatabase(profile.id, database), { schema, table: detail.name, filters: [], rawWhere: `NOT (${rule}\n)`, sort: null, limit: 1, offset: 0 }) : undefined}
            onChange={(part) => change({ checks: draft.checks!.map((y) => (y.id === c.id ? { ...y, ...part } : y)) })}
            onRemove={() => change({ checks: draft.checks!.filter((y) => y.id !== c.id) })} />)}
          <button className="quiet add" disabled={duck && !!detail} title={duck && detail ? 'DuckDB only takes these when a table is created' : undefined} onClick={() => change({ checks: [...(draft.checks ?? []), { id: draftId(), from: null, name: '', sql: '' }] })}><Icon name="plus" size={13} />Add check</button>
          {draft.checks?.some((c) => c.from === null) && <p className="muted small">A condition that every row has to keep, such as price &gt;= 0. The server refuses a row that breaks it, whichever program writes it.</p>}
          </>}

          {error && <ErrorPanel error={error} />}
          {statements.length > 0 && (
            <div className="preview">
              <h3>{drawing ? 'This runs when you create it' : 'This will run'}</h3>
              <Sql className="block tall" engine={engine} text={statements.map((s) => `${s};`).join('\n')} />
              {engine === 'mysql' && detail && <p className="muted small">MySQL cannot undo a change to a table, and may lock a large one while it works.</p>}
            </div>
          )}
        </fieldset>
      )}
    </Modal>
  )
}

/** One rule. Before it is added, the rows that are there already can be tried on it. */
function CheckLine({ check, nr, engine, count, onChange, onRemove }: {
  check: CheckDraft; nr: number; engine: Engine; count: ((rule: string) => Promise<string>) | undefined; onChange: (part: Partial<CheckDraft>) => void; onRemove: () => void
}): ReactElement {
  const [tried, setTried] = useState<{ rule: string; text: string; tone: 'good' | 'bad' } | 'busy' | null>(null)
  const rule = check.sql.trim()
  const attempt = async (): Promise<void> => {
    setTried('busy')
    try {
      const n = await count!(rule)
      setTried(n === '0' ? { rule, text: 'Every row keeps it', tone: 'good' } : { rule, text: `${formatCount(Number(n))} ${n === '1' ? 'row breaks' : 'rows break'} it`, tone: 'bad' })
    } catch (e) {
      setTried({ rule, text: errorInfo(e).message, tone: 'bad' })
    }
  }
  if (check.from !== null) {
    return (
      <div className="draft-line">
        <span className="check-name">{check.name || <span className="muted">No name</span>}</span>
        <span className="grow check-rule"><Sql className="plain" engine={engine} text={check.sql} /></span>
        <button className="icon-button" aria-label={`Remove check ${check.name || nr}`} disabled={!!check.fixed} title={check.fixed} onClick={onRemove}><Icon name="trash" /></button>
      </div>
    )
  }
  return (
    <div className="draft-line">
      <input aria-label={`Name of check ${nr}`} value={check.name} placeholder="Name (optional)" onChange={(e) => onChange({ name: e.target.value })} />
      <input aria-label={`Condition of check ${nr}`} className="mono grow" spellCheck={false} value={check.sql} placeholder="price >= 0" onChange={(e) => onChange({ sql: e.target.value })} />
      {tried && tried !== 'busy' && tried.rule === rule && <span className="check-tried" data-tone={tried.tone} role="status">{tried.text}</span>}
      {count && <button disabled={!rule || tried === 'busy'} title="Counts the rows that break it now. The server does not add a check that rows break." onClick={() => void attempt()}>{tried === 'busy' ? <span className="spinner" /> : null}Try it</button>}
      <button className="icon-button" aria-label={`Remove check ${check.name || nr}`} onClick={onRemove}><Icon name="trash" /></button>
    </div>
  )
}
