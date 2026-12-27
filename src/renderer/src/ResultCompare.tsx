import { useMemo, useState, type ReactElement } from 'react'
import { compareResults, suggestKey } from '../../shared/compareResults'
import { isClipped, type Cell, type Engine, type ResultSet } from '../../shared/types'
import { formatCount } from './actions'
import { Grid } from './Grid'
import { Icon } from './icons'
import { useVeil } from './veil'

/** A result that this one can be compared with. */
export interface OtherResult { label: string; set: ResultSet }
type Selected = { anchor: { row: number; col: number }; focus: { row: number; col: number } } | null
const shown = (cell: Cell | undefined): string => (cell === null || cell === undefined ? 'NULL' : isClipped(cell) ? cell.preview : cell === '' ? "''" : cell)

export function ResultCompare({ set, other, engine, onClose }: { set: ResultSet; other: OtherResult; engine: Engine; onClose: () => void }): ReactElement {
  const [chosen, setChosen] = useState<number[] | null>(null)
  const [everything, setEverything] = useState(false)
  const [selection, setSelection] = useState<Selected>(null)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const suggested = useMemo(() => suggestKey(set, other.set), [set, other])
  const key = chosen ?? suggested
  const found = useMemo(() => compareResults(set, other.set, key), [set, other, key.join()])
  const rows = everything ? found.rows : found.rows.filter((r) => r.kind !== 'same')
  const cells = useMemo(() => rows.map((r): Cell[] => (r.now ?? r.before!).map((c, i) => (r.changed.includes(i) ? `${shown(r.before![i])} → ${shown(c)}` : c))), [found, everything])
  const veil = useVeil(found.columns, cells)
  const changed = useMemo(() => new Set(rows.flatMap((r, row) => r.changed.map((c) => `${row}:${c}`))), [found, everything])
  const { counts } = found
  const cut = [...(set.truncated || other.set.truncated ? ['Not every row was read, so some may only seem to be missing'] : []),
    ...(found.onlyNow.length ? [`Only here: ${found.onlyNow.join(', ')}`] : []), ...(found.onlyBefore.length ? [`Only in the other: ${found.onlyBefore.join(', ')}`] : [])]
  return (
    <div className="pivot">
      <div className="subbar">
        <span>Compared with <strong title={other.label}>{other.label.split(' on ')[0]}</strong></span>
        <label className="chart-pick"><span className="muted">Match rows by</span>
          <select value={key.length === 1 ? key[0] : key.length ? 'both' : ''} onChange={(e) => { setSelection(null); setChosen(e.target.value === '' ? [] : e.target.value === 'both' ? suggested : [Number(e.target.value)]) }}>
            {suggested.length > 1 && <option value="both">{suggested.map((i) => found.columns[i]!.name).join(' and ')}</option>}
            {found.columns.map((c, i) => <option key={i} value={i}>{c.name}</option>)}
            <option value="">Every column</option>
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={everything} onChange={(e) => { setSelection(null); setEverything(e.target.checked) }} />Also show rows that are the same</label>
        <span className="grow" />
        <button className="quiet" onClick={onClose}><Icon name="close" size={13} />Stop comparing</button>
      </div>
      <p className="small pivot-note" role="status">
        <span className="warn">{formatCount(counts.different)} different</span>, <span className="good">{formatCount(counts.new)} new</span>, <span className="bad">{formatCount(counts.gone)} gone</span>, <span className="muted">{formatCount(counts.same)} the same{cut.length ? `. ${cut.join('. ')}` : ''}</span>
      </p>
      {!found.columns.length ? <p className="empty">These two results have no column with the same name.</p> : !rows.length ? <p className="empty">Both results are the same.</p>
        : <Grid engine={engine} columns={veil.columns} rows={veil.rows} personal={veil.kinds} selection={selection} onSelect={setSelection} hidden={hidden} onHide={setHidden} changed={changed}
            editing={{ canEdit: () => false, isDirty: () => false, rowState: (r) => (rows[r]?.kind === 'new' ? 'new' : rows[r]?.kind === 'gone' ? 'deleted' : null), onEdit: () => {}, onPaste: () => {} }} />}
    </div>
  )
}
