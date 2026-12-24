import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { buildSql, EMPTY_BUILD, HOWS, howsFor, linkedTables, nameFor, sums, withoutColumns, withoutTable, type Built, type BuiltColumn, type BuiltFilter, type How } from '../../shared/build'
import type { SqlEngine } from '../../shared/rows'
import type { ColumnKind, FilterOp, ResultSet, TableDetail } from '../../shared/types'
import { formatCount } from './actions'
import type { Known } from './dialects'
import { Modal } from './dialogs'
import { Grid, type CellRef } from './Grid'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { Sql } from './Sql'

const OPS: Record<FilterOp, string> = { '=': 'is', '!=': 'is not', '<': 'is less than', '<=': 'is at most', '>': 'is more than', '>=': 'is at least', contains: 'contains', 'starts with': 'starts with', in: 'is one of', 'is null': 'is empty', 'is not null': 'is not empty' }
const TRIED = 50

/** Makes a SELECT by clicking. `start` is what was built here before. */
export function BuildDialog({ connection, database, slot, engine, known, start, onUse, onClose }: {
  connection: string
  /** Where the catalog looks for tables. */
  database: string
  /** The session that tries the query. */
  slot: string
  engine: SqlEngine
  known: Known
  start: Built | null
  onUse: (sql: string, built: Built, run: boolean) => void
  onClose: () => void
}): ReactElement {
  const { main, tables } = known.catalog
  const [built, setBuilt] = useState<Built>(start ?? EMPTY_BUILD)
  const [details, setDetails] = useState<ReadonlyMap<string, TableDetail>>(new Map())
  const [problem, setProblem] = useState<string | null>(null)
  const [tried, setTried] = useState<{ sql: string; set: ResultSet } | null>(null)
  const [busy, setBusy] = useState(false)
  const used = useRef(false)
  const keyOf = (schema: string, name: string): string => JSON.stringify([schema, name])
  const detailOf = (as: string): TableDetail | undefined => { const t = built.tables.find((x) => x.as === as); return t && details.get(keyOf(t.schema, t.name)) }
  useEffect(() => {
    for (const t of built.tables) {
      if (details.has(keyOf(t.schema, t.name))) continue
      api.table(connection, database, t.schema || main, t.name).then((d) => setDetails((all) => new Map(all).set(keyOf(t.schema, t.name), d)), (error) => setProblem(errorInfo(error).message))
    }
  }, [built.tables])
  useEffect(() => () => { if (used.current) void api.closeTab(connection, slot).catch(() => {}) }, [])

  const kindOf = (as: string, column: string): ColumnKind => detailOf(as)?.columns.find((c) => c.name === column)?.kind ?? 'text'
  const ready = built.tables.every((t) => details.has(keyOf(t.schema, t.name)))
  const { sql, wrong } = useMemo(() => {
    if (!ready) return { sql: null, wrong: null }
    try { return { sql: buildSql(built, engine, main, kindOf), wrong: null } } catch (error) { return { sql: null, wrong: (error as Error).message } }
  }, [built, details])
  const change = (part: Partial<Built>): void => { setProblem(null); setBuilt((b) => ({ ...b, ...part })) }
  const columnTo = (id: string, part: Partial<BuiltColumn>): void => setBuilt((b) => {
    const columns = b.columns.map((c) => (c.id === id ? { ...c, ...part } : c))
    // A condition on a sum goes away with the sum.
    return withoutColumns({ ...b, columns }, () => false)
  })
  const filterTo = (id: string, part: Partial<BuiltFilter>): void => setBuilt((b) => ({ ...b, filters: b.filters.map((f) => (f.id === id ? { ...f, ...part } : f)) }))
  const toggle = (table: string, column: string): void => setBuilt((b) => (b.columns.some((c) => c.table === table && c.column === column)
    ? withoutColumns(b, (c) => c.table === table && c.column === column)
    : { ...b, columns: [...b.columns, { id: crypto.randomUUID(), table, column, how: 'value' }] }))
  const several = built.tables.length > 1
  const label = (c: { table: string; column: string }): string => (!c.column ? 'Number of rows' : several ? `${c.table}.${c.column}` : c.column)

  const links = linkedTables(built, known.keys, main)
  const others = tables.filter((t) => !links.some((l) => l.table.name === t.name && l.table.schema === t.schema))
  const add = (value: string): void => {
    const link = links.find((l) => JSON.stringify(l.table) === value)
    if (link) return change({ tables: [...built.tables, link.table] })
    const [schema, name] = JSON.parse(value) as [string, string]
    const as = nameFor(name, built.tables)
    const above = built.tables.at(-1)
    if (!above) return change({ tables: [{ as, schema, name }] })
    // Without a key, the first pair with the same name is the best guess.
    const own = tables.find((t) => t.schema === schema && t.name === name)?.columns.map((c) => c.name) ?? []
    const there = detailOf(above.as)?.columns.map((c) => c.name) ?? []
    const shared = own.find((c) => c !== 'id' && there.includes(c)) ?? own.find((c) => there.includes(c))
    change({ tables: [...built.tables, { as, schema, name, join: { all: false, with: above.as, on: [{ own: shared ?? own[0] ?? '', other: shared ?? there[0] ?? '' }] } }] })
  }
  const attempt = async (): Promise<void> => {
    if (!sql || busy) return
    setBusy(true)
    setProblem(null)
    used.current = true
    try {
      const report = await api.run(connection, { tab: slot, database, script: sql, maxRows: TRIED, manualCommit: false, repeated: true })
      const outcome = report.outcomes[0]
      if (outcome?.error) setProblem(outcome.error.message)
      const set = outcome?.results[0]
      setTried(set ? { sql, set } : null)
    } catch (error) {
      setProblem(errorInfo(error).message)
    } finally {
      setBusy(false)
    }
  }
  const [selection, setSelection] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  const totals = built.columns.filter((c) => sums(c.how) || !c.column)

  return (
    <Modal title="Build a query" width={1080} onClose={onClose} footer={<>
      {built.tables.length > 0 && <button className="quiet" onClick={() => { setBuilt(EMPTY_BUILD); setTried(null); setProblem(null) }}>Start again</button>}
      <span className="grow" />
      <button disabled={!sql || busy} onClick={() => void attempt()}>{busy ? 'Reading' : 'Try it'}</button>
      <button disabled={!sql} onClick={() => onUse(sql!, built, false)}>Put in editor</button>
      <button className="primary" disabled={!sql} onClick={() => onUse(sql!, built, true)}><Icon name="play" />Run</button>
    </>}>
      <div className="build">
        <div className="build-side">
          <h3>Tables</h3>
          {built.tables.map((t) => {
            const detail = detailOf(t.as)
            return (
              <section key={t.as} aria-label={t.as}>
                <header><Icon name="table" size={14} /><strong title={t.name}>{t.as}</strong><span className="grow" /><button className="icon-button" aria-label={`Remove ${t.as}`} title="Remove" onClick={() => setBuilt((b) => withoutTable(b, t.as))}><Icon name="close" size={12} /></button></header>
                {t.join && (
                  <div className="build-join">
                    {t.join.on.map((o, i) => {
                      const set = (part: Partial<typeof o>): void => change({ tables: built.tables.map((x) => (x.as === t.as ? { ...x, join: { ...x.join!, on: x.join!.on.map((y, n) => (n === i ? { ...y, ...part } : y)) } } : x)) })
                      return <div key={i}>
                        <select aria-label={`Column of ${t.as}`} value={o.own} onChange={(e) => set({ own: e.target.value })}>{(detail?.columns.map((c) => c.name) ?? [o.own]).map((c) => <option key={c}>{c}</option>)}</select>
                        <span>=</span>
                        <select aria-label={`Column of ${t.join!.with}`} value={o.other} onChange={(e) => set({ other: e.target.value })}>{(detailOf(t.join!.with)?.columns.map((c) => c.name) ?? [o.other]).map((c) => <option key={c} value={c}>{t.join!.with}.{c}</option>)}</select>
                      </div>
                    })}
                    <label className="check small"><input type="checkbox" checked={t.join.all} onChange={(e) => change({ tables: built.tables.map((x) => (x.as === t.as ? { ...x, join: { ...x.join!, all: e.target.checked } } : x)) })} />Keep {t.join.with} without a match</label>
                  </div>
                )}
                <div className="build-columns">
                  {!detail ? <span className="muted small">Loading</span> : detail.columns.map((c) => <button key={c.name} title={c.type} aria-pressed={built.columns.some((x) => x.table === t.as && x.column === c.name)} onClick={() => toggle(t.as, c.name)}>{c.name}</button>)}
                </div>
              </section>
            )
          })}
          <select aria-label={built.tables.length ? 'Add a table' : 'Choose a table'} value="" onChange={(e) => add(e.target.value)}>
            <option value="" disabled>{built.tables.length ? 'Add a table' : 'Choose a table'}</option>
            {links.length > 0 && <optgroup label="Linked by a key">{links.map((l) => <option key={JSON.stringify(l.table)} value={JSON.stringify(l.table)}>{l.label}</option>)}</optgroup>}
            <optgroup label={links.length ? 'Other tables' : 'Tables'}>{others.map((t) => <option key={keyOf(t.schema, t.name)} value={keyOf(t.schema, t.name)}>{t.schema === main ? t.name : `${t.schema}.${t.name}`}</option>)}</optgroup>
          </select>
        </div>
        <div className="build-main">
          {!built.tables.length ? <div className="empty"><p><strong>Choose a table to start</strong></p><p className="muted">Click the columns you want, sum them up, and add conditions. The SQL is written as you go.</p></div> : <>
            <h3>Columns</h3>
            {!built.columns.length && <p className="muted small">Every column, until you click some at the left.</p>}
            <ul aria-label="Columns">
              {built.columns.map((c, i) => (
                <li key={c.id}>
                  <span title={label(c)}>{label(c)}</span>
                  {c.column ? <select aria-label={`What to show of ${label(c)}`} value={c.how} onChange={(e) => columnTo(c.id, { how: e.target.value as How })}>{howsFor(kindOf(c.table, c.column)).map((h) => <option key={h} value={h}>{HOWS[h]}</option>)}</select> : <span />}
                  <select aria-label={`Order of ${label(c)}`} value={c.sort ?? ''} onChange={(e) => columnTo(c.id, { sort: (e.target.value || undefined) as BuiltColumn['sort'] })}><option value="">Not sorted</option><option value="up">Low to high</option><option value="down">High to low</option></select>
                  <button className="icon-button" aria-label={`Move ${label(c)} up`} title="Move up" disabled={i === 0} onClick={() => { const columns = built.columns.toSpliced(i, 1); columns.splice(i - 1, 0, c); change({ columns }) }}><Icon name="ascending" size={12} /></button>
                  <button className="icon-button" aria-label={`Remove ${label(c)}`} title="Remove" onClick={() => setBuilt((b) => withoutColumns(b, (x) => x.id === c.id))}><Icon name="close" size={12} /></button>
                </li>
              ))}
            </ul>
            <button className="link" onClick={() => change({ columns: [...built.columns, { id: crypto.randomUUID(), table: built.tables[0]!.as, column: '', how: 'count' }] })}>Add the number of rows</button>

            <h3>Conditions</h3>
            <ul aria-label="Conditions">
              {built.filters.map((f) => (
                <li key={f.id} data-condition>
                  <select aria-label="Column" value={JSON.stringify(f.on)} onChange={(e) => filterTo(f.id, { on: JSON.parse(e.target.value) as BuiltFilter['on'] })}>
                    {built.tables.map((t) => <optgroup key={t.as} label={t.as}>{(detailOf(t.as)?.columns ?? []).map((c) => { const on = { table: t.as, column: c.name }; return <option key={c.name} value={JSON.stringify(on)}>{label(on)}</option> })}</optgroup>)}
                    {totals.length > 0 && <optgroup label="Summed up">{totals.map((c) => <option key={c.id} value={JSON.stringify({ pick: c.id })}>{c.column ? `${HOWS[c.how]} of ${label(c)}` : label(c)}</option>)}</optgroup>}
                  </select>
                  <select aria-label="Condition" value={f.op} onChange={(e) => filterTo(f.id, { op: e.target.value as FilterOp })}>{Object.entries(OPS).map(([op, words]) => <option key={op} value={op}>{words}</option>)}</select>
                  {f.op.startsWith('is ') ? <span /> : <input aria-label="Value" value={f.value} placeholder={f.op === 'in' ? 'one, two, three' : 'Value'} onChange={(e) => filterTo(f.id, { value: e.target.value })} />}
                  <button className="icon-button" aria-label="Remove this condition" title="Remove" onClick={() => change({ filters: built.filters.filter((x) => x.id !== f.id) })}><Icon name="close" size={12} /></button>
                </li>
              ))}
            </ul>
            <button className="link" disabled={!detailOf(built.tables[0]!.as)} onClick={() => change({ filters: [...built.filters, { id: crypto.randomUUID(), on: { table: built.tables[0]!.as, column: detailOf(built.tables[0]!.as)!.columns[0]!.name }, op: '=', value: '' }] })}>Add a condition</button>
            <div className="build-more">
              {built.filters.length > 1 && <label className="check"><input type="checkbox" checked={built.any} onChange={(e) => change({ any: e.target.checked })} />One of them is enough</label>}
              <label className="check"><input type="checkbox" checked={built.different} onChange={(e) => change({ different: e.target.checked })} />Leave out repeated rows</label>
              <label className="check">At most<input type="number" min={1} aria-label="Most rows" value={built.limit ?? ''} placeholder="all" onChange={(e) => change({ limit: Number(e.target.value) >= 1 ? Math.trunc(Number(e.target.value)) : null })} />rows</label>
            </div>
            {sql && <Sql className="block tall" engine={engine} text={sql} />}
            {(wrong ?? problem) && <p className="outcome" role="alert">{wrong ?? problem}</p>}
            {tried && <>
              <p className="muted small">{tried.set.rows.length ? `${tried.set.truncated ? `The first ${TRIED}` : formatCount(tried.set.rows.length)} ${tried.set.rows.length === 1 ? 'row' : 'rows'}` : 'No rows'}{tried.sql !== sql && ', before your last change'}</p>
              {tried.set.rows.length > 0 && <div className="with-inspector build-rows"><Grid engine={engine} columns={tried.set.columns} rows={tried.set.rows} selection={selection} onSelect={setSelection} hidden={NONE} onHide={() => {}} /></div>}
            </>}
          </>}
        </div>
      </div>
    </Modal>
  )
}
const NONE: ReadonlySet<string> = new Set()
