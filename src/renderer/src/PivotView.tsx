import { useMemo, useState, type ReactElement } from 'react'
import type { Combine } from '../../shared/chart'
import { buildPivot, type Period, type PivotConfig } from '../../shared/pivot'
import type { Engine, ResultSet } from '../../shared/types'
import { formatCount } from './actions'
import { Grid } from './Grid'
import { Icon } from './icons'
import { api } from './request'
import { attempt, toast } from './state'
import { useVeiledSet } from './veil'

type Selected = { anchor: { row: number; col: number }; focus: { row: number; col: number } } | null

export function PivotView({ set: whole, config, engine, onChange, onMore }: { set: ResultSet; config: PivotConfig; engine: Engine; /** Runs the query again for all of its rows. */ onMore?: (() => Promise<void>) | undefined; onChange: (config: PivotConfig) => void }): ReactElement {
  const set = useVeiledSet(whole)
  const table = useMemo(() => buildPivot(set.columns, set.rows, config, engine === 'sqlite'), [set, config, engine])
  const [selection, setSelection] = useState<Selected>(null)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [sort, setSort] = useState<{ column: string; descending: boolean } | null>(null)
  const rows = useMemo(() => {
    const at = sort ? table.columns.findIndex((c) => c.name === sort.column) : -1
    if (at < 0) return [...table.rows, table.total]
    const numeric = table.columns[at]!.kind === 'number'
    const text = (v: unknown): string | null => (typeof v === 'string' ? v : null)
    return [...table.rows.toSorted((x, y) => {
      const [a, b] = [text(x[at]), text(y[at])]
      if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1
      return (numeric ? Number(a) - Number(b) : a.localeCompare(b, 'en', { numeric: true })) * (sort!.descending ? -1 : 1)
    }), table.total]
  }, [table, sort])
  const [reading, setReading] = useState(false)
  const change = (next: Partial<PivotConfig>): void => { setSelection(null); setSort(null); onChange({ ...config, ...next }) }
  const columns = set.columns.map((c, i) => [i, c.name] as const)
  const numbers = columns.filter(([i]) => set.columns[i]!.kind === 'number')
  const [first, second] = config.rows
  const free = columns.filter(([i]) => i !== first)
  const dates = [...config.rows, config.across].some((c) => c !== null && set.columns[c]!.kind === 'temporal')
  const pick = (label: string, value: number | null, options: readonly (readonly [number, string])[], none: string | null, on: (v: number | null) => void): ReactElement => (
    <label className="chart-pick"><span className="muted">{label}</span>
      <select value={value ?? ''} onChange={(e) => on(e.target.value === '' ? null : Number(e.target.value))}>
        {none !== null && <option value="">{none}</option>}
        {options.map(([i, name]) => <option key={i} value={i}>{name}</option>)}
      </select>
    </label>
  )
  const counting = config.combine === 'count' || config.value === null
  const save = async (): Promise<void> => {
    const saved = await attempt(() => api.saveSheet('pivot', table.columns, [...rows]))
    if (saved) toast(`Saved ${formatCount(table.rows.length)} ${table.rows.length === 1 ? 'row' : 'rows'}`, 'good')
  }
  return (
    <div className="pivot" data-blank>
      <div className="subbar">
        {pick('Rows', first!, columns, null, (v) => change({ rows: [v!, ...(second !== undefined && second !== v ? [second] : [])], across: config.across === v ? null : config.across }))}
        {columns.length > 1 && pick('then', second ?? null, free.filter(([i]) => i !== config.across), 'Nothing', (v) => change({ rows: v === null ? [first!] : [first!, v] }))}
        {columns.length > 1 && pick('Columns', config.across, free.filter(([i]) => i !== second), 'Nothing', (across) => change({ across }))}
        {pick('Show', counting ? null : config.value, numbers, 'Number of rows', (value) => change({ value, combine: value === null ? 'count' : counting ? 'sum' : config.combine }))}
        {!counting && (
          <label className="chart-pick"><span className="muted">Combine by</span>
            <select value={config.combine} onChange={(e) => change({ combine: e.target.value as Combine })}><option value="sum">Sum</option><option value="average">Average</option><option value="min">Lowest</option><option value="max">Highest</option></select>
          </label>
        )}
        {dates && (
          <label className="chart-pick"><span className="muted">Dates by</span>
            <select value={config.period} onChange={(e) => change({ period: e.target.value as Period })}><option value="year">Year</option><option value="month">Month</option><option value="day">Day</option><option value="exact">Exact time</option></select>
          </label>
        )}
        <span className="grow" />
        <button className="quiet" title="Save as Excel" onClick={() => void save()}><Icon name="download" />Save as Excel</button>
      </div>
      {(table.notes.length > 0 || set.truncated) && <p className="muted small pivot-note">{[...(set.truncated ? [`Made from the ${formatCount(set.rows.length)} rows shown. The query has more`] : []), ...table.notes].join('. ')}.{set.truncated && onMore && <> <button className="link" disabled={reading} onClick={() => { setReading(true); void onMore().finally(() => setReading(false)) }}>{reading ? 'Reading' : 'Read up to 100,000 rows'}</button></>}</p>}
      <Grid engine={engine} columns={table.columns} rows={rows} selection={selection} onSelect={setSelection} hidden={hidden} onHide={setHidden} editing={{ canEdit: () => false, isDirty: () => false, rowState: (r) => (r === rows.length - 1 ? 'total' : null), onEdit: () => {}, onPaste: () => {} }} sort={sort} setSort={(s) => { setSelection(null); setSort(s) }}
        onSort={(column) => { setSelection(null); setSort((s) => (s?.column !== column ? { column, descending: true } : s.descending ? { column, descending: false } : null)) }} />
    </div>
  )
}
