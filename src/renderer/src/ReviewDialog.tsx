import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { read } from '../../shared/names'
import { reviewSql, withoutIndex, type Finding } from '../../shared/review'
import { splitStatements } from '../../shared/sql'
import { isRelational, type Engine } from '../../shared/types'
import type { Known } from './dialects'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api } from './request'
import { Sql } from './Sql'

const MARKS = { wrong: 'warning', slow: 'schedule', note: 'describe' } as const
/** Row stores, where reading a whole table is what an index avoids. */
const INDEXED = (engine: Engine): boolean => isRelational(engine) && engine !== 'duckdb'
const LOOKED_AT = 6

/** What stands out in a query before it runs. */
export function ReviewDialog({ connection, database, engine, sql, known, onFix, onAsk, onClose }: {
  connection: string
  database: string
  engine: Engine
  sql: string
  known: Known
  /** Puts a changed query in place of this one. */
  onFix: (sql: string) => void
  onAsk: (() => void) | undefined
  onClose: () => void
}): ReactElement {
  const [text, setText] = useState(sql)
  const [slow, setSlow] = useState<{ sql: string; found: Finding[] } | null>(null)
  const findings = useMemo(() => reviewSql(text, engine, known.catalog), [text, engine, known])
  useEffect(() => {
    let gone = false
    const look = async (): Promise<Finding[]> => {
      if (!INDEXED(engine)) return []
      const wanted = new Map(splitStatements(text, engine).flatMap((s) => read(s.sql, s.start, engine, known.catalog).sources).flatMap((s) => (s.table && !s.table.view ? [[`${s.table.schema}.${s.table.name}`, s.table] as const] : [])))
      const list = [...wanted.values()].slice(0, LOOKED_AT)
      const sizes = new Map((await Promise.all([...new Set(list.map((t) => t.schema))].map((schema) => api.objects(connection, database, schema).then((all) => all.map((o) => [`${schema}.${o.name}`, o.rowEstimate] as const))))).flat())
      const tables = await Promise.all(list.map(async (t) => ({ detail: await api.table(connection, database, t.schema, t.name), rows: sizes.get(`${t.schema}.${t.name}`) ?? null })))
      return withoutIndex(text, engine, known.catalog, tables)
    }
    // Without rights to look at the tables, the rest of the review still stands.
    void look().catch(() => []).then((found) => { if (!gone) setSlow({ sql: text, found }) })
    return () => { gone = true }
  }, [text, engine, known, connection, database])
  const ready = slow?.sql === text
  const order = { wrong: 0, slow: 1, note: 2 }
  const all = [...findings, ...(ready ? slow.found : [])].toSorted((a, b) => order[a.level] - order[b.level] || a.from - b.from)
  const fix = (f: NonNullable<Finding['fix']>): void => {
    const next = text.slice(0, f.from) + f.text + text.slice(f.to)
    setText(next)
    onFix(next)
  }
  return (
    <Modal title="Review" width={620} onClose={onClose} footer={<>
      {onAsk && <button onClick={onAsk}><Icon name="spark" />Ask AI for a review too</button>}
      <span className="grow" />
      <button className="primary" onClick={onClose}>Close</button>
    </>}>
      <Sql className="block faster-sql" engine={engine} text={text} />
      {all.length > 0 && <ul className="review" aria-label="Findings">
        {all.map((f) => (
          <li key={`${f.from}:${f.title}`} aria-label={f.title} data-level={f.level}>
            <Icon name={MARKS[f.level]} />
            <div>
              <strong>{f.title}</strong>
              <code>{text.slice(f.from, f.to).replace(/\s+/g, ' ').slice(0, 80)}</code>
              <p className="muted">{f.why}</p>
              {f.fix && <button onClick={() => fix(f.fix!)}>{f.fix.name}</button>}
            </div>
          </li>
        ))}
      </ul>}
      {!ready ? <p className="muted" role="status"><span className="spinner" /> Looking at the tables and their indexes</p> : !all.length && <p className="review-fine" role="status"><Icon name="check" />Nothing stands out. This looks for common mistakes and missing indexes, and cannot tell whether the query answers your question.</p>}
    </Modal>
  )
}
