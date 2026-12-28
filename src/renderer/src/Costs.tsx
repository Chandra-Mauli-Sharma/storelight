import { useEffect, useState, type ReactElement } from 'react'
import type { Costs as Found, CostlyQuery, DbErrorInfo } from '../../shared/types'
import { readSize } from '../../shared/bigquery'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { newQuery, useApp, type ActivityTab as Tab } from './state'

/** The list prices. A contract can have others, so the price can be changed. */
const USUAL = { bytes: 6.25, credits: 3 }
const TIB = 2 ** 40
const kept = (unit: Found['unit']): number => { const n = Number(localStorage.getItem(`storelight.price.${unit}`)); return n > 0 ? n : USUAL[unit] }
export const money = (amount: number, unit: Found['unit'], price: number): string => {
  const value = (unit === 'bytes' ? amount / TIB : amount) * price
  return value > 0 && value < 0.01 ? '<$0.01' : `$${value >= 100 ? formatCount(Math.round(value)) : value.toFixed(2)}`
}
const size = (amount: number, unit: Found['unit']): string => (unit === 'bytes' ? readSize(amount) : `${amount >= 100 ? formatCount(Math.round(amount)) : amount.toFixed(2)} credits`)

/** What the queries of the last 30 days cost, by day, by person and by query. */
export function Costs({ tab, active, choice }: { tab: Tab; active: boolean; choice: ReactElement | null }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const [found, setFound] = useState<Found | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [picked, setPicked] = useState<CostlyQuery | null>(null)
  const [price, setPrice] = useState('')
  const load = async (): Promise<void> => {
    setError(null)
    setPicked(null)
    try { const next = await api.costs(tab.connectionId, tab.id); setFound(next); setPrice(String(kept(next.unit))) } catch (e) { setError(errorInfo(e)) }
  }
  useEffect(() => void load(), [tab.id])
  useCommands({ refresh: () => void load() }, active)

  const unit = found?.unit ?? 'bytes'
  const each = Number(price) > 0 ? Number(price) : USUAL[unit]
  const change = (value: string): void => { setPrice(value); if (Number(value) > 0) localStorage.setItem(`storelight.price.${unit}`, value) }
  const most = Math.max(1, ...(found?.days ?? []).map((d) => d.amount))
  const open = (sql: string): void => newQuery({ connectionId: tab.connectionId, database: '', sql })
  const { missing } = found ?? {}
  return (
    <div className="tab-body">
      <div className="toolbar">
        {choice}
        <span className="grow" />
        {found && !missing && <label className="price">$<input aria-label={unit === 'bytes' ? 'Price of a TiB' : 'Price of a credit'} inputMode="decimal" value={price} onChange={(e) => change(e.target.value)} /> for {unit === 'bytes' ? 'a TiB' : 'a credit'}</label>}
        <button className="quiet" onClick={() => void load()}><Icon name="refresh" />Refresh</button>
      </div>
      {error && <ErrorPanel error={error} />}
      <div className="activity costs">
        {missing ? (
          <div className="empty">
            <p>{missing.message}</p>
            {missing.sql && <><Sql className="block" engine={profile!.engine} text={missing.sql} /><p><button onClick={() => open(missing.sql!)}>Open as a query</button></p></>}
          </div>
        ) : !found ? !error && <p className="empty">Loading</p> : !found.days.length ? <p className="empty">The service has counted no queries in the last 30 days.</p> : (
          <>
            <div className="cost-top">
              <div className="cost-total"><b>{money(found.total, unit, each)}</b><span className="muted">{size(found.total, unit)} in the last 30 days{found.own ? ', for your own queries' : ''}</span></div>
              <div className="cost-days" role="img" aria-label={`Cost by day, the most is ${money(most, unit, each)}`}>
                {found.days.map((d) => <i key={d.day} title={`${d.day}: ${money(d.amount, unit, each)}, ${size(d.amount, unit)}`} style={{ height: `${Math.max(2, (d.amount / most) * 100)}%` }} />)}
              </div>
            </div>
            <p className="muted cost-note">
              {unit === 'bytes'
                ? 'An estimate from what Google charged for reading, at the price on demand. The first TiB of a month is free, and a project with reserved slots pays for those and not for bytes.'
                : 'Credits that the warehouses used. What one query took leaves out the time a warehouse stood idle, and queries under a tenth of a second. The service counts up to eight hours late.'}
            </p>
            <div className="cost-lists">
              <Shares title="By person" rows={found.people.map((p) => ({ name: p.name || 'Unknown', amount: p.amount, note: p.runs ? `${formatCount(p.runs)} ${p.runs === 1 ? 'query' : 'queries'}` : '' }))} unit={unit} price={each} />
              {found.places.length > 0 && <Shares title="By warehouse" rows={found.places.map((p) => ({ name: p.name, amount: p.amount, note: '' }))} unit={unit} price={each} />}
            </div>
            {found.queries.length > 0 && (
              <table>
                <thead><tr><th>Query</th><th>Who</th><th className="num">Cost</th><th className="num">{unit === 'bytes' ? 'Read' : 'Credits'}</th><th className="num">Runs</th><th className="num">One run</th></tr></thead>
                <tbody>
                  {found.queries.map((q, i) => (
                    <tr key={i} tabIndex={0} aria-selected={q === picked} onClick={() => setPicked(q)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPicked(q) } }}>
                      <td className="sql mono">{q.sql.replace(/\s+/g, ' ').slice(0, 300)}</td>
                      <td>{q.user}</td>
                      <td className="num">{money(q.amount, unit, each)}</td>
                      <td className="num">{unit === 'bytes' ? readSize(q.amount) : q.amount.toFixed(3)}</td>
                      <td className="num">{formatCount(q.runs)}</td>
                      <td className="num">{money(q.amount / Math.max(1, q.runs), unit, each)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
      {picked && (
        <div className="process" role="region" aria-label="Query">
          <div className="toolbar">
            <button className="primary" onClick={() => open(picked.sql)}>Open as a query</button>
            <span className="grow" />
            <span className="muted">{[picked.user, `${formatCount(picked.runs)} ${picked.runs === 1 ? 'run' : 'runs'}`, `${money(picked.amount, unit, each)} in all`].filter(Boolean).join(' · ')}</span>
          </div>
          <Sql className="block" engine={profile!.engine} text={picked.sql} />
        </div>
      )}
    </div>
  )
}

function Shares({ title, rows, unit, price }: { title: string; rows: { name: string; amount: number; note: string }[]; unit: Found['unit']; price: number }): ReactElement {
  const all = rows.reduce((n, r) => n + r.amount, 0) || 1
  return (
    <section aria-label={title}>
      <h3>{title}</h3>
      {rows.slice(0, 8).map((r) => (
        <div key={r.name} className="cost-row">
          <span className="cost-name" title={r.name}>{r.name}</span>
          <span className="share"><span className="bar" aria-hidden="true"><i style={{ width: `${(r.amount / all) * 100}%` }} /></span></span>
          <span className="num">{money(r.amount, unit, price)}</span>
          <span className="muted">{r.note || size(r.amount, unit)}</span>
        </div>
      ))}
      {rows.length > 8 && <p className="muted">and {rows.length - 8} more</p>}
    </section>
  )
}
