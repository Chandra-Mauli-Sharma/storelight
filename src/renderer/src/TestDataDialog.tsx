import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { guessPlan, MAKERS, MAX_TEST_ROWS, random, rowMaker, type ColumnPlan, type Maker, type TestDataContext } from '../../shared/testData'
import type { DbErrorInfo, ProfileSummary } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { catalogDatabase, toast } from './state'

const RANGED: Maker[] = ['integer', 'decimal', 'date', 'datetime']

/** Fills a table with made-up rows. */
export function TestDataDialog({ profile, database, schema, table, onDone, onClose }: { profile: ProfileSummary; database: string; schema: string; table: string; onDone: () => void; onClose: () => void }): ReactElement {
  const [context, setContext] = useState<TestDataContext | null>(null)
  const [plan, setPlan] = useState<ColumnPlan[]>([])
  const [count, setCount] = useState('100')
  const [typed, setTyped] = useState('')
  const [rows, setRows] = useState<number | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const job = useRef('')
  const where = catalogDatabase(profile.id, database)
  const production = profile.environment === 'production'
  const busy = rows !== null
  useEffect(() => window.bridge.onExportProgress((p) => { if (p.jobId === job.current) setRows(p.rows) }), [])
  useEffect(() => {
    void api.testData(profile.id, where, schema, table).then((c) => { setContext(c); setPlan(guessPlan(c, profile.engine)) }, (e: unknown) => setError(errorInfo(e)))
  }, [])

  const example = useMemo((): { rows: Record<string, string | null>[]; problem: string } => {
    if (!context) return { rows: [], problem: '' }
    try {
      const maker = rowMaker(context, plan, profile.engine, random(7))
      return { rows: [0, 1].map(() => { const row = maker.row(); return Object.fromEntries(maker.columns.map((c, i) => [c, row[i]!])) }), problem: '' }
    } catch (e) {
      return { rows: [], problem: errorInfo(e).message }
    }
  }, [context, plan])
  const amount = /^\d{1,9}$/.test(count.trim()) ? Number(count) : 0
  const fits = amount >= 1 && amount <= MAX_TEST_ROWS

  const start = async (): Promise<void> => {
    job.current = crypto.randomUUID()
    setError(null)
    setRows(0)
    try {
      const added = await api.fillTable(profile.id, where, schema, table, { jobId: job.current, plan, count: amount })
      toast(`Added ${formatCount(added)} ${added === 1 ? 'row' : 'rows'} to ${table}`, 'good')
      onDone()
      onClose()
    } catch (e) {
      const info = errorInfo(e)
      if (info.code === 'CANCELLED') toast('Stopped. Nothing was added.')
      else setError(info)
    } finally {
      setRows(null)
    }
  }
  const change = (column: string, next: Partial<ColumnPlan>): void => setPlan((all) => all.map((p) => (p.column === column ? { ...p, ...next } : p)))
  const linked = (column: string): string | undefined => context?.detail.foreignKeys.find((k) => k.columns.includes(column))?.refTable

  return (
    <Modal title={`Fill ${table} with test data`} width={920} onClose={() => { if (!busy) onClose() }} footer={
      <>
        {busy && <span className="exporting" role="status"><span className="spinner" /> {formatCount(rows)} rows</span>}
        {!busy && example.problem && <span className="bad small">{example.problem}</span>}
        <span className="grow" />
        {busy ? <button onClick={() => void api.cancelExport(job.current)}>Stop</button> : <button onClick={onClose}>Cancel</button>}
        <button className={production ? 'danger' : 'primary'} disabled={busy || !context || !fits || example.problem !== '' || (production && typed !== profile.name)} onClick={() => void start()}>Add {fits ? formatCount(amount) : ''} {amount === 1 ? 'row' : 'rows'}</button>
      </>
    }>
      {!context ? !error && <p className="muted">Reading the table</p> : (
        <div className="copy-to">
          <label className="field"><span>Rows to add</span><input value={count} inputMode="numeric" disabled={busy} onChange={(e) => setCount(e.target.value)} /></label>
          <div className="test-columns">
            <table>
              <thead><tr><th>Column</th><th>Fill with</th><th>Limits</th><th>Left empty</th><th>Looks like</th></tr></thead>
              <tbody>
                {plan.map((p) => {
                  const c = context.detail.columns.find((x) => x.name === p.column)!
                  const to = linked(p.column)
                  return (
                    <tr key={p.column}>
                      <td><strong>{p.column}</strong><div className="muted small">{c.type}</div></td>
                      <td>
                        <select aria-label={`Fill ${p.column} with`} value={p.maker} disabled={busy} onChange={(e) => change(p.column, { maker: e.target.value as Maker, min: '', max: '' })}>
                          {(Object.keys(MAKERS) as Maker[]).filter((m) => (m !== 'link' || to) && (m !== 'empty' || c.nullable)).map((m) => <option key={m} value={m}>{m === 'link' ? `A row of ${to}` : MAKERS[m]}</option>)}
                        </select>
                      </td>
                      <td>
                        {RANGED.includes(p.maker) && <span className="range"><input aria-label={`Lowest ${p.column}`} placeholder="From" value={p.min} disabled={busy} onChange={(e) => change(p.column, { min: e.target.value })} /><input aria-label={`Highest ${p.column}`} placeholder="To" value={p.max} disabled={busy} onChange={(e) => change(p.column, { max: e.target.value })} /></span>}
                        {p.maker === 'choice' && <input aria-label={`List for ${p.column}`} placeholder="One, two, three" defaultValue={p.choices.join(', ')} disabled={busy} onChange={(e) => change(p.column, { choices: e.target.value.split(',').map((v) => v.trim()).filter(Boolean) })} />}
                      </td>
                      <td>{c.nullable && p.maker !== 'auto' && p.maker !== 'empty' && <select aria-label={`How often ${p.column} is empty`} value={p.empty} disabled={busy} onChange={(e) => change(p.column, { empty: Number(e.target.value) })}>{[0, 10, 25, 50, 90].map((n) => <option key={n} value={n}>{n ? `${n}%` : 'Never'}</option>)}</select>}</td>
                      <td className="sample">{example.rows.map((r, i) => <div key={i} title={r[p.column] ?? undefined}>{r[p.column] ?? <span className="muted">{p.maker === 'auto' ? '' : 'NULL'}</span>}</div>)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <p className="muted small">Everything is made up, and email addresses use example.com. {profile.engine === 'mongodb' ? 'The fields are those of the documents that are there now.' : profile.engine === 'clickhouse' ? 'If something fails, what was added before stays.' : 'Either all rows are added or none.'}</p>
          {production && <label className="field"><span>This writes to production. Type <strong>{profile.name}</strong> to continue</span><input value={typed} disabled={busy} onChange={(e) => setTyped(e.target.value)} /></label>}
        </div>
      )}
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}
