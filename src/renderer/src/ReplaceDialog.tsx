import { useMemo, useState, type ReactElement } from 'react'
import { replaceIn, replaceProblem, replacesAll, textColumns, type Replacing } from '../../shared/replace'
import { rowNoun, type Cell, type Engine, type TableDetail } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'

export interface Found { row: number; column: string; from: string; to: string }
const SHOWN = 6
/** The part around the first difference, so that a long text shows what changes in it. */
function near(from: string, to: string): [string, string] {
  let at = 0
  while (at < from.length && from[at] === to[at]) at++
  const start = Math.max(0, at - 16)
  const cut = (t: string): string => `${start ? '…' : ''}${t.slice(start, start + 48)}${t.length > start + 48 ? '…' : ''}`
  return [cut(from), cut(to)]
}

export function ReplaceDialog({ first, engine, detail, rows, canEdit, filtered, total, onHere, onEverywhere, onClean, onClose }: {
  first: string
  engine: Engine
  detail: TableDetail
  /** The page, with what was edited in it. */
  rows: Cell[][]
  canEdit: (row: number, col: number) => boolean
  filtered: boolean
  total: number | string | null
  onHere: (found: Found[]) => void
  onEverywhere: (r: Replacing) => void
  onClean: (() => void) | undefined
  onClose: () => void
}): ReactElement {
  const [r, setR] = useState<Replacing>({ find: first, replace: '', exact: true, whole: false, column: null })
  const every = replacesAll(engine)
  const [everywhere, setEverywhere] = useState(every)
  const [problem, setProblem] = useState<string | null>(null)
  const columns = useMemo(() => textColumns(detail, engine), [detail, engine])
  const set = (part: Partial<Replacing>): void => { setR({ ...r, ...part }); setProblem(null) }
  const noun = rowNoun(engine)
  const found = useMemo(() => {
    const at = columns.filter((c) => r.column === null || c.name === r.column).map((c) => [c.name, detail.columns.indexOf(c)] as const)
    return rows.flatMap((row, i) => at.flatMap(([column, c]): Found[] => {
      const to = canEdit(i, c) ? replaceIn(row[c], r) : null
      return to === null ? [] : [{ row: i, column, from: row[c] as string, to }]
    }))
  }, [r, rows, columns])
  const go = (): void => {
    const wrong = replaceProblem(r, engine, everywhere) ?? (!everywhere && !found.length ? 'Nothing on this page has that text.' : null)
    if (wrong) return setProblem(wrong)
    if (everywhere) onEverywhere(r)
    else onHere(found)
  }
  const all = filtered ? `Every ${noun} that passes the filter` : 'The whole table'
  return (
    <Modal title={`Find and replace in ${detail.name}`} width={560} onClose={onClose} footer={<>{problem && <span className="bad" role="alert">{problem}</span>}<span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" onClick={go}>{everywhere ? 'Rehearse…' : 'Replace on this page'}</button></>}>
      {!columns.length ? <p className="empty">This table has no column with text.</p> : (
        <form className="pin-form" onSubmit={(e) => { e.preventDefault(); go() }}>
          <div className="replace-texts">
            <label className="field"><span>Find</span><input autoFocus value={r.find} onFocus={(e) => e.target.select()} onChange={(e) => set({ find: e.target.value })} /></label>
            <label className="field"><span>Replace with</span><input value={r.replace} placeholder="Nothing" onChange={(e) => set({ replace: e.target.value })} /></label>
          </div>
          <label className="field"><span>In</span><select value={r.column ?? ''} onChange={(e) => set({ column: e.target.value || null })}><option value="">Every column with text</option>{columns.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}</select></label>
          <div className="replace-how">
            <label className="check"><input type="checkbox" checked={r.exact} onChange={(e) => set({ exact: e.target.checked })} />Match capitals</label>
            <label className="check"><input type="checkbox" checked={r.whole} onChange={(e) => set({ whole: e.target.checked })} />Only whole values</label>
          </div>
          {every && <div className="segments" role="group" aria-label="Where">
            <button type="button" aria-pressed={everywhere} onClick={() => { setEverywhere(true); setProblem(null) }}>{all}{total !== null ? ` (${formatCount(Number(total))})` : ''}</button>
            <button type="button" aria-pressed={!everywhere} onClick={() => { setEverywhere(false); setProblem(null) }}>This page ({formatCount(rows.length)})</button>
          </div>}
          {r.find && <section className="replace-found" aria-label="On this page">
            <p className="muted small">{found.length ? `On this page, ${formatCount(found.length)} ${found.length === 1 ? 'value changes' : 'values change'}${found.length > SHOWN ? ', such as' : ''}:` : 'No value on this page changes.'}</p>
            <ul>{found.slice(0, SHOWN).map((f) => { const [from, to] = near(f.from, f.to); return <li key={`${f.row}:${f.column}`}><span className="muted">{f.column}</span><del>{from}</del> <ins>{to || <i>empty</i>}</ins></li> })}</ul>
          </section>}
          <p className="muted small">{everywhere ? 'A rehearsal shows every row before and after, and takes it all back. Then you decide.' : 'The new values are marked in the table. Nothing is saved until you save them.'}</p>
          {onClean && <p className="small">Is the same thing written in different ways? <button type="button" className="link" onClick={onClean}>Clean up a column…</button></p>}
          <button type="submit" hidden />
        </form>
      )}
    </Modal>
  )
}
