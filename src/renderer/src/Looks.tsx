import { useVirtualizer } from '@tanstack/react-virtual'
import { useMemo, useRef, useState, type ReactElement } from 'react'
import { COPY_AS, COPY_OPTIONS, writeAs, type CopyAs } from '../../shared/copyAs'
import { uniqueNames } from '../../shared/export'
import type { Cell, Engine, ResultColumn } from '../../shared/types'
import { cellText, formatCount } from './actions'
import { columnKey, Grid, type CellRef } from './Grid'
import { Icon } from './icons'
import { ContextMenu, heightOf, type MenuItem } from './menu'
import { api } from './request'
import { toast, useApp } from './state'
import { setVeil } from './veil'

export const LOOKS = { table: 'Table', cards: 'Cards', beside: 'Rows side by side', text: 'Text' } as const
export type Look = keyof typeof LOOKS
type Selection = { anchor: CellRef; focus: CellRef } | null

interface Rows {
  columns: ResultColumn[]
  rows: Cell[][]
  hidden: ReadonlySet<string>
  engine: Engine
  firstRowNumber?: number
  selection: Selection
  onSelect: (selection: Selection) => void
}

/** Chooses how the rows are shown, below them. */
export function LookButton({ look, onLook, tall, onTall, onColumns, disabled = false }: { onColumns?: () => void; look: Look; onLook: (look: Look) => void; tall: boolean; onTall: (tall: boolean) => void; disabled?: boolean }): ReactElement {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const veil = useApp((s) => s.settings.veil)
  const items: MenuItem[] = [
    ...(Object.keys(LOOKS) as Look[]).map((l) => ({ label: LOOKS[l], checked: look === l, run: () => onLook(l) })), 'line',
    { label: 'Hide personal data', checked: veil, run: () => void setVeil(!veil) },
    { label: tall ? 'Rows of one line' : 'Taller rows', disabled: look !== 'table', run: () => onTall(!tall) },
    ...(onColumns ? [{ label: 'Choose columns…', run: onColumns }] : []),
  ]
  return (
    <>
      <button className="quiet" disabled={disabled} aria-haspopup="menu" title="Show the rows in another way" onClick={(e) => { const box = e.currentTarget.getBoundingClientRect(); setAt({ x: box.left, y: box.top - heightOf(items) }) }}><Icon name={look === 'cards' ? 'dashboards' : look === 'text' ? 'code' : 'table'} />{look === 'table' ? 'View' : LOOKS[look]}</button>
      {at && <ContextMenu x={at.x} y={at.y} close={() => setAt(null)} items={items} />}
    </>
  )
}
/** Kept for every table, until it is changed. */
export function useTall(): [boolean, (tall: boolean) => void] {
  const [tall, setTall] = useState(() => localStorage.getItem('tall-rows') === 'yes')
  return [tall, (next) => { setTall(next); localStorage.setItem('tall-rows', next ? 'yes' : 'no') }]
}

export function OtherLook({ look, ...from }: Rows & { look: Exclude<Look, 'table'> }): ReactElement {
  if (!from.rows.length) return <p className="empty grow">No rows</p>
  return look === 'cards' ? <Cards {...from} /> : look === 'beside' ? <Beside {...from} /> : <AsText {...from} />
}
const shownOf = ({ columns, hidden }: Rows): number[] => columns.map((_, i) => i).filter((i) => !hidden.has(columnKey(columns[i]!, i)))

/** One card for each row, with every value below its name. */
function Cards(from: Rows): ReactElement {
  const { columns, rows, firstRowNumber = 1, selection, onSelect } = from
  const scroller = useRef<HTMLDivElement>(null)
  const shown = shownOf(from)
  const list = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => 60 + Math.ceil(shown.length / 4) * 48, overscan: 4, initialOffset: 0 })
  return (
    <div className="row-cards" ref={scroller} role="list" aria-label="Rows as cards" tabIndex={0}>
      <div style={{ height: list.getTotalSize(), position: 'relative' }}>
        {list.getVirtualItems().map((v) => (
          <article key={v.key} role="listitem" ref={list.measureElement} data-index={v.index} style={{ transform: `translateY(${v.start}px)` }} data-current={selection?.focus.row === v.index ? '' : undefined}>
            <header>{formatCount(firstRowNumber + v.index)}</header>
            <dl>
              {shown.map((c) => {
                const cell = rows[v.index]![c]
                const text = cellText(cell)
                const at = { row: v.index, col: c }
                return (
                  <div key={c} data-long={text.length > 60 ? '' : undefined} data-focused={selection?.focus.row === v.index && selection.focus.col === c ? '' : undefined} onClick={() => onSelect({ anchor: at, focus: at })}
                    onDoubleClick={() => { void api.copy(text); toast(`Copied ${columns[c]!.name}`) }} title="Double-click to copy">
                    <dt>{columns[c]!.name}</dt>
                    <dd>{cell === null ? <span className="null">NULL</span> : cell === undefined ? <span className="null">default</span> : text === '' ? <span className="null">Empty</span> : text.slice(0, 600)}</dd>
                  </div>
                )
              })}
            </dl>
          </article>
        ))}
      </div>
    </div>
  )
}

const MOST_BESIDE = 100
/** The table on its side: a line for each column, and the rows next to each other. */
function Beside(from: Rows): ReactElement {
  const { columns, rows, firstRowNumber = 1, selection, engine } = from
  // The rows that were selected when this was opened, when there are several.
  const [picked] = useState(() => {
    const [top, bottom] = selection ? [Math.min(selection.anchor.row, selection.focus.row), Math.max(selection.anchor.row, selection.focus.row)] : [0, 0]
    return top === bottom ? null : { top, bottom }
  })
  const [differ, setDiffer] = useState(false)
  const [own, setOwn] = useState<Selection>(null)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const first = picked && picked.top < rows.length ? picked.top : 0
  const some = useMemo(() => rows.slice(first, Math.min(picked && first === picked.top ? picked.bottom + 1 : rows.length, first + MOST_BESIDE)), [rows, picked, first])
  const turned = useMemo((): { columns: ResultColumn[]; rows: Cell[][] } => {
    const lines = shownOf(from).filter((c) => !differ || some.some((r) => r[c] === null !== (some[0]![c] === null) || cellText(r[c]) !== cellText(some[0]![c])))
    return {
      columns: [{ name: 'Column', type: '', kind: 'text' }, ...some.map((_, i): ResultColumn => ({ name: `Row ${firstRowNumber + first + i}`, type: '', kind: 'text' }))],
      rows: lines.map((c) => [columns[c]!.name, ...some.map((r) => r[c] ?? null)]),
    }
  }, [some, columns, from.hidden, differ, first, firstRowNumber])
  return (
    <div className="pivot look">
      <div className="subbar">
        <span className="muted">{picked && first === picked.top ? `The ${formatCount(some.length)} selected rows` : rows.length > some.length ? `The first ${formatCount(some.length)} rows. Select rows in the table to see those` : `${formatCount(some.length)} ${some.length === 1 ? 'row' : 'rows'}`}</span>
        <label className="check"><input type="checkbox" checked={differ} disabled={some.length < 2} onChange={(e) => { setOwn(null); setDiffer(e.target.checked) }} />Only what differs</label>
      </div>
      {turned.rows.length ? <Grid engine={engine} columns={turned.columns} rows={turned.rows} selection={own} onSelect={setOwn} hidden={hidden} onHide={setHidden} keep={0} /> : <p className="empty">These rows are the same in every column.</p>}
    </div>
  )
}

const TEXTS = ['text', 'json', 'yaml', 'lines', 'markdown', 'csv'] as const satisfies CopyAs[]
/** More than this is slow to lay out, and nobody reads it. */
const MOST_TEXT = 1_000_000
function AsText(from: Rows): ReactElement {
  const { columns, rows, engine } = from
  const [format, setFormat] = useState<(typeof TEXTS)[number]>(() => TEXTS.find((f) => f === localStorage.getItem('look-text')) ?? 'json')
  const { text, count } = useMemo(() => {
    const shown = shownOf(from)
    const block = { columns: shown.map((i) => columns[i]!), rows: rows.map((r) => shown.map((i) => r[i] ?? null)) }
    const names = uniqueNames(block.columns)
    let count = Math.min(rows.length, 5000)
    for (;;) {
      const some = { ...block, rows: block.rows.slice(0, count) }
      // For reading, each value of JSON gets a line of its own.
      const text = format === 'json' ? JSON.stringify(some.rows.map((r) => Object.fromEntries(some.columns.map((c, i) => [names[i]!, readJson(r[i], c)]))), null, 2) : writeAs(some, format, { ...COPY_OPTIONS, nulls: 'NULL' }, { engine, table: null, keys: [] })
      if (text.length <= MOST_TEXT || count === 1) return { text, count }
      count = Math.max(1, Math.floor(count / 2))
    }
  }, [rows, columns, from.hidden, format])
  return (
    <div className="pivot look">
      <div className="subbar">
        <label className="chart-pick"><span className="muted">Format</span><select value={format} onChange={(e) => { const f = e.target.value as typeof format; setFormat(f); localStorage.setItem('look-text', f) }}>{TEXTS.map((f) => <option key={f} value={f}>{COPY_AS[f]}</option>)}</select></label>
        {count < rows.length && <span className="muted">The first {formatCount(count)} rows. Export to get all of them</span>}
        <span className="grow" />
        <button className="quiet" onClick={() => { void api.copy(text); toast(`Copied ${formatCount(count)} ${count === 1 ? 'row' : 'rows'}`) }}><Icon name="copy" />Copy this text</button>
      </div>
      <textarea readOnly spellCheck={false} wrap="off" aria-label="Rows as text" value={text} />
    </div>
  )
}
function readJson(cell: Cell | undefined, column: ResultColumn): unknown {
  if (cell === null || cell === undefined) return null
  const text = cellText(cell)
  if (column.kind === 'boolean' && (text === 'true' || text === 'false')) return text === 'true'
  // A number that would be rounded stays text.
  if (column.kind === 'number' && String(Number(text)) === text) return Number(text)
  if (column.kind === 'json' && !/\d{16}/.test(text)) { try { return JSON.parse(text) as unknown } catch { return text } }
  return text
}
