import { useEffect, useState, type ReactElement } from 'react'
import { grouped } from '../../shared/dashboard'
import { isClipped, type Affected } from '../../shared/types'
import { api } from './request'

/** The rows that a statement would reach, as they are before it runs. */
export function Affects({ affected: { rows, columns, sample } }: { affected: Affected }): ReactElement {
  return (
    <div className="affects">
      <p><strong>{rows === '0' ? 'No row matches right now.' : `Changes ${grouped(rows)} ${rows === '1' ? 'row' : 'rows'}.`}</strong>{sample.length > 0 && (Number(rows) > sample.length ? ` The first ${sample.length} as they are now:` : ' As they are now:')}</p>
      {sample.length > 0 && <div className="affects-rows"><table><thead><tr>{columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead><tbody>{sample.map((row, r) => <tr key={r}>{row.map((cell, i) => <td key={i}>{cell === null ? <i className="muted">NULL</i> : (isClipped(cell) ? cell.preview : cell).slice(0, 80)}</td>)}</tr>)}</tbody></table></div>}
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
