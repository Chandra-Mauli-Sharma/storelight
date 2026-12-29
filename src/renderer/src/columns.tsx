import { useMemo, useState, type ReactElement } from 'react'
import { arrange, arrangement, columnIds, moved, NO_LAYOUT, readLayouts, withLayout, type ColumnLayout } from '../../shared/columnLayout'
import type { ResultColumn } from '../../shared/types'
import { Modal } from './dialogs'
import { columnKey } from './Grid'
import { Icon } from './icons'

const PLACE = 'column-layouts'

export interface Columns {
  /** Where each column is taken from, or null when they stand as they came. */
  from: number[] | null
  columns: ResultColumn[]
  /** By columnKey, in the order shown. */
  hidden: ReadonlySet<string>
  setHidden: (keys: ReadonlySet<string>) => void
  kept: ReadonlySet<string>
  setKept: (keys: ReadonlySet<string>) => void
  move: (from: number, to: number) => void
  reset: () => void
}

/** The order of columns, and which are hidden or stay at the left. With a place, it is the same when the table is opened again. */
export function useColumns(given: ResultColumn[], place: string | null): Columns {
  const [layout, setLayout] = useState<ColumnLayout>(() => (place && readLayouts(localStorage.getItem(PLACE)).find(([p]) => p === place)?.[1]) || NO_LAYOUT)
  const change = (next: ColumnLayout): void => {
    setLayout(next)
    if (place) localStorage.setItem(PLACE, JSON.stringify(withLayout(readLayouts(localStorage.getItem(PLACE)), place, next)))
  }
  return useMemo(() => {
    const own = columnIds(given)
    const from = arrangement(own, layout.order)
    const columns = arrange(given, from)
    const ids = arrange(own, from)
    const keysOf = (list: string[]): ReadonlySet<string> => new Set(ids.flatMap((id, i) => (list.includes(id) ? [columnKey(columns[i]!, i)] : [])))
    const idsOf = (keys: ReadonlySet<string>): string[] => ids.filter((_, i) => keys.has(columnKey(columns[i]!, i)))
    return {
      from, columns, hidden: keysOf(layout.hidden), kept: keysOf(layout.kept),
      setHidden: (keys) => change({ ...layout, hidden: idsOf(keys) }),
      setKept: (keys) => change({ ...layout, kept: idsOf(keys) }),
      move: (a, b) => {
        const order = moved(ids, a, b)
        change({ ...layout, order: arrangement(own, order) ? order : [] })
      },
      reset: () => change(NO_LAYOUT),
    }
  }, [given, layout, place])
}

/** Every column with its place, so that several can be hidden or moved in one go. */
export function ColumnsDialog({ of, keys, onClose }: { of: Columns; keys?: string[]; onClose: () => void }): ReactElement {
  const { columns, hidden, setHidden, kept, setKept, move, reset, from } = of
  const [text, setText] = useState('')
  const [dragged, setDragged] = useState<number | null>(null)
  const [over, setOver] = useState<number | null>(null)
  const needle = text.trim().toLowerCase()
  const found = columns.map((c, i) => ({ c, i, key: columnKey(c, i) })).filter(({ c }) => c.name.toLowerCase().includes(needle))
  const visible = columns.length - hidden.size
  const all = found.every(({ key }) => !hidden.has(key))
  const show = (list: string[], on: boolean): void => {
    const next = new Set(hidden)
    for (const k of list) on ? next.delete(k) : next.add(k)
    // One has to stay, or there is nothing to see.
    if (next.size >= columns.length) next.delete(list[0]!)
    setHidden(next)
  }
  return (
    <Modal title="Columns" width={480} onClose={onClose} footer={<><button disabled={!from && !hidden.size && !kept.size} onClick={reset}>Back to the start</button><span className="grow" /><button className="primary" onClick={onClose}>Done</button></>}>
      <div className="columns-dialog">
        <div className="columns-find">
          <input data-first type="search" aria-label="Find a column" placeholder="Find a column" value={text} onChange={(e) => setText(e.target.value)} />
          <label className="check"><input type="checkbox" checked={all} disabled={!found.length} onChange={() => show(found.map((f) => f.key), !all)} />All</label>
          <span className="muted small">{visible} of {columns.length} shown</span>
        </div>
        <ul aria-label="Columns">
          {found.map(({ c, i, key }) => (
            <li key={key} draggable={!needle} data-dragged={dragged === i ? '' : undefined} data-over={over === i && dragged !== null && dragged !== i ? (dragged < i ? 'below' : 'above') : undefined}
              onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.name); setDragged(i) }} onDragEnd={() => { setDragged(null); setOver(null) }}
              onDragOver={(e) => { if (dragged !== null) { e.preventDefault(); setOver(i) } }} onDrop={(e) => { e.preventDefault(); if (dragged !== null && dragged !== i) move(dragged, i) }}>
              <label className="check"><input type="checkbox" checked={!hidden.has(key)} disabled={!hidden.has(key) && visible === 1} onChange={(e) => show([key], e.target.checked)} /><span>{keys?.includes(c.name) && <Icon name="key" size={12} />} {c.name}</span></label>
              <small className="mono muted">{c.type}</small>
              <button className="icon-button" aria-pressed={kept.has(key)} aria-label={`Keep ${c.name} in sight at the left`} title="Keep in sight at the left" onClick={() => { const next = new Set(kept); if (!next.delete(key)) next.add(key); setKept(next) }}><Icon name="pin" size={14} /></button>
              <button className="icon-button" aria-label={`Move ${c.name} up`} title="Move up" disabled={i === 0} onClick={() => move(i, i - 1)}><Icon name="ascending" size={13} /></button>
              <button className="icon-button" aria-label={`Move ${c.name} down`} title="Move down" disabled={i === columns.length - 1} onClick={() => move(i, i + 1)}><Icon name="descending" size={13} /></button>
            </li>
          ))}
          {!found.length && <li className="muted">No column has this in its name.</li>}
        </ul>
        <p className="muted small">You can also drag a column by its name above the rows.</p>
      </div>
    </Modal>
  )
}
