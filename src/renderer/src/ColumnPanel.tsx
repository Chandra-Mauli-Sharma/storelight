import { useEffect, useState, type ReactElement } from 'react'
import type { ColumnSummary } from '../../shared/columnSummary'
import type { DbErrorInfo, ResultColumn } from '../../shared/types'
import { cover, type PersonalKind } from '../../shared/personal'
import { formatCount } from './actions'
import { Icon } from './icons'
import { errorInfo } from './request'

const share = (n: number, of: number): string => {
  const percent = of ? (n / of) * 100 : 0
  return percent > 0 && percent < 0.1 ? '<0.1%' : percent < 100 && percent > 99.9 ? '>99.9%' : `${Number(percent.toFixed(1))}%`
}
/** Long fractions say nothing, but digits before the point are never cut. */
const short = (value: string): string => value.replace(/(\.\d{2})\d+$/, '$1')

/** Shows what a column holds. A click on a value filters by it, where that is possible. */
export function ColumnPanel({ column, personal = null, load, stop, onFilter, of, onClose }: {
  column: ResultColumn
  /** Set while the values of this column are covered. */
  personal?: PersonalKind | null
  /** A new function means that there is something else to count. */
  load: () => Promise<ColumnSummary>
  stop?: () => void
  /** Null stands for no value. */
  onFilter?: (value: string | null) => void
  /** Which rows were counted. */
  of: string
  onClose: () => void
}): ReactElement {
  const [summary, setSummary] = useState<ColumnSummary | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  useEffect(() => {
    let current = true
    setSummary(null)
    setError(null)
    load().then((s) => { if (current) setSummary(s) }, (e) => { if (current) setError(errorInfo(e)) })
    return () => { current = false; stop?.() }
  }, [load])
  const seen = (value: string): string => (personal ? cover(value, personal) : value)
  const most = summary?.top[0]?.count ?? 0
  const filled = summary ? summary.total - summary.empty : 0
  const every = summary !== null && filled > 0 && summary.different === filled
  const facts: [string, string][] = !summary ? [] : [
    ['Different', formatCount(summary.different)],
    ...(summary.low !== null ? [[column.kind === 'temporal' ? 'First' : 'Lowest', seen(summary.low)] as [string, string]] : []),
    ...(summary.high !== null ? [[column.kind === 'temporal' ? 'Last' : 'Highest', seen(summary.high)] as [string, string]] : []),
    ...(summary.average !== null && !personal ? [['Average', short(summary.average)] as [string, string]] : []),
  ]
  return (
    <aside className="inspector column-panel" aria-label={`Summary of ${column.name}`}>
      <header>
        <strong>{column.name}</strong><small className="muted">{column.type}</small>
        <span className="grow" />
        <button className="icon-button" aria-label="Close the summary" onClick={onClose}><Icon name="close" /></button>
      </header>
      {error ? <p className="empty" role="alert">{error.message}</p> : !summary ? (
        <p className="empty" role="status"><span className="spinner" /> Counting{stop && <> <button className="link" onClick={stop}>Stop</button></>}</p>
      ) : (
        <div className="column-facts">
          <p className="muted">{formatCount(summary.total)} {summary.total === 1 ? 'row' : 'rows'}{of}</p>
          <div className="fill-bar" role="img" aria-label={`${share(filled, summary.total)} have a value`}><i style={{ width: `${summary.total ? (filled / summary.total) * 100 : 0}%` }} /></div>
          <p className="fill-text">
            <span>{share(filled, summary.total)} filled</span>
            {summary.empty > 0 && onFilter ? <button className="link" onClick={() => onFilter(null)}>{formatCount(summary.empty)} empty</button> : <span className="muted">{summary.empty ? `${formatCount(summary.empty)} empty` : 'None empty'}</span>}
          </p>
          <dl>{facts.map(([name, value]) => <div key={name}><dt>{name}</dt><dd title={value}>{value}</dd></div>)}</dl>
          {every && filled > 10 ? <p className="muted once">No value repeats.</p> : summary.top.length > 0 && (
            <>
              <h4>Most common</h4>
              <ul>
                {summary.top.map((t, i) => {
                  const inside = <><i style={{ width: `${(t.count / most) * 100}%` }} /><span>{t.value === '' ? <em>blank text</em> : seen(t.value).slice(0, 200).replace(/\s*\n\s*/g, ' ⏎ ')}</span><small title={share(t.count, summary.total)}>{formatCount(t.count)}</small></>
                  return <li key={i}>{onFilter && summary.exact ? <button title={`Show only these ${formatCount(t.count)}`} onClick={() => onFilter(t.value)}>{inside}</button> : <div title={seen(t.value).slice(0, 500)}>{inside}</div>}</li>
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </aside>
  )
}
