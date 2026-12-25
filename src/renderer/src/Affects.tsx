import { useEffect, useState, type ReactElement } from 'react'
import { grouped } from '../../shared/dashboard'
import { isClipped, type Affected, type Cell } from '../../shared/types'
import { api } from './request'

const textOf = (cell: Cell): string => (cell === null ? 'NULL' : isClipped(cell) ? cell.preview : cell)
const Value = ({ cell, most = 80 }: { cell: Cell; most?: number }): ReactElement => {
  const text = textOf(cell)
  return cell === null ? <i className="muted">NULL</i> : cell === '' ? <i className="muted">empty</i> : <>{text.length > most ? `${text.slice(0, most - 1)}…` : text}</>
}
const alike = (a: Cell, b: Cell): boolean => JSON.stringify(a) === JSON.stringify(b)

/** The rows that a statement would reach, as they are before it runs, and what it would make of them. */
export function Affects({ affected: { verb, rows, columns, sample, after } }: { affected: Affected }): ReactElement {
  // What changes comes right after the first column, which mostly says which row it is.
  const set = after?.columns ?? []
  const order = [...new Set([...(columns.length ? [0] : []), ...set, ...columns.keys()])]
  const first = Number(rows) > sample.length ? `The first ${sample.length}` : ''
  return (
    <div className="affects">
      <p>
        <strong>{rows === '0' ? 'No row matches right now.' : `${verb === 'DELETE' ? 'Deletes' : 'Changes'} ${grouped(rows)} ${rows === '1' ? 'row' : 'rows'}.`}</strong>
        {sample.length > 0 && (after ? ` ${first || 'Here'}, with the old and the new value:` : ` ${first || 'As they are now'}${first ? ' as they are now' : ''}:`)}
      </p>
      {sample.length > 0 && (
        <div className="affects-rows"><table>
          <thead><tr>{order.map((i) => <th key={i}>{columns[i]}</th>)}</tr></thead>
          <tbody>{sample.map((row, r) => (
            <tr key={r}>{order.map((i) => {
              const old = row[i] ?? null
              const at = set.indexOf(i)
              const now = at < 0 ? old : after!.rows[r]?.[at] ?? null
              return alike(old, now) ? <td key={i}><Value cell={old} /></td> : <td key={i} data-new title={`${textOf(old)}\n→ ${textOf(now)}`.slice(0, 2000)}><del><Value cell={old} most={24} /></del> <ins><Value cell={now} most={40} /></ins></td>
            })}</tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  )
}

/** The same for a statement that the person is about to run. Shows nothing when it cannot be told. */
export function AffectsOf({ connection, database, sql }: { connection: string; database: string; sql: string }): ReactElement | null {
  const [affected, setAffected] = useState<Affected | null>(null)
  useEffect(() => {
    let gone = false
    void api.affected(connection, database, sql).then((a) => { if (!gone) setAffected(a) }, () => {})
    return () => { gone = true }
  }, [connection, database, sql])
  return affected && <Affects affected={affected} />
}
