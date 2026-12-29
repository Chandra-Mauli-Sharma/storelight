import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { filterFrom, MAX_CARDS, suggestShow, widthFor, type CardShow, type Dashboard } from '../../shared/dashboard'
import type { ChartConfig } from '../../shared/chart'
import type { ParamValue } from '../../shared/params'
import type { Engine, ResultSet } from '../../shared/types'
import { ask, Modal, Nothing } from './dialogs'
import { Icon } from './icons'
import { lastValues } from './params'
import { api } from './request'
import { SharedFooter, ShareButton } from './Sharing'
import { attempt, openDashboard, renameDashboardTabs, toast } from './state'

const countCards = (d: Dashboard): string => (d.cards.length ? `${d.cards.length} ${d.cards.length === 1 ? 'card' : 'cards'}` : 'Empty')

export function DashboardsDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [all, setAll] = useState<Dashboard[] | null>(null)
  const load = (): void => void attempt(() => api.dashboards()).then((d) => d && setAll(d))
  useEffect(load, [])
  const make = async (): Promise<void> => {
    const name = (await ask({ title: 'New dashboard', confirm: 'Create', input: { label: 'Name', value: '' } }))?.text.trim()
    if (!name) return
    const board: Dashboard = { id: crypto.randomUUID(), name, cards: [], every: null }
    if (await attempt(async () => { await api.saveDashboard(board); return true })) { openDashboard(board); onClose() }
  }
  const rename = async (d: Dashboard): Promise<void> => {
    const name = (await ask({ title: `Rename ${d.name}`, confirm: 'Rename', input: { label: 'Name', value: d.name } }))?.text.trim()
    if (!name || name === d.name) return
    await attempt(async () => { await api.saveDashboard({ ...d, name }); renameDashboardTabs(d.id, name) })
    load()
  }
  const remove = async (d: Dashboard): Promise<void> => {
    if (!(await ask({ title: `Remove ${d.name}?`, body: <p>{d.cards.length ? `Its ${countCards(d)} are removed too. ` : ''}{d.shared ? 'Its file in the shared folder is removed. ' : ''}Nothing changes in your databases.</p>, confirm: 'Remove', danger: true }))) return
    await attempt(() => api.removeDashboard(d.id))
    load()
  }
  const add = <button autoFocus className="primary" onClick={() => void make()}><Icon name="plus" />New dashboard</button>
  const none = all?.length === 0
  return (
    <Modal title="Dashboards" width={560} onClose={onClose} footer={<><SharedFooter changed={load} /><span className="grow" />{!none && add}</>}>
      <div className="saved-list">
        {none && <Nothing icon="dashboards" action={add}><p>Put numbers, charts and tables from any of your databases on one page.<br />Make a dashboard, or choose Pin below the result of a query.</p></Nothing>}
        {all?.map((d) => (
          <div key={d.id}>
            <button onClick={() => { openDashboard(d); onClose() }}><strong>{d.name}</strong><span className="muted">{countCards(d)}</span></button>
            <ShareButton kind="dashboards" item={d} changed={load} />
            <button className="icon-button" aria-label={`Rename ${d.name}`} title="Rename" onClick={() => void rename(d)}><Icon name="edit" /></button>
            <button className="icon-button" aria-label={`Remove ${d.name}`} title="Remove" onClick={() => void remove(d)}><Icon name="trash" /></button>
          </div>
        ))}
      </div>
    </Modal>
  )
}

/** Puts the query of a result on a dashboard. */
export function PinDialog({ set, sql, written, engine, connectionId, database, title: first, chart, onClose }: { set: ResultSet; sql: string; written: string | undefined; engine: Engine; connectionId: string; database: string; title: string; chart: ChartConfig | null; onClose: () => void }): ReactElement {
  const [all, setAll] = useState<Dashboard[] | null>(null)
  const [to, setTo] = useState('')
  const [name, setName] = useState('My dashboard')
  const [title, setTitle] = useState(first)
  const [show, setShow] = useState<CardShow>(chart ? 'chart' : suggestShow(set.columns, set.rows))
  useEffect(() => void attempt(() => api.dashboards()).then((d) => { if (!d) return; setAll(d); const last = localStorage.getItem('dashboard'); setTo((d.find((x) => x.id === last) ?? d[0])?.id ?? '') }), [])
  const values = useMemo(() => (written ? lastValues(written, engine) : new Map<string, ParamValue>()), [written, engine])
  // A piece of SQL cannot become a filter, so then the values stay in the query.
  const names = [...values].some(([, v]) => v.kind === 'sql') ? [] : [...values.keys()]
  const pin = async (): Promise<void> => {
    const board: Dashboard = all?.find((d) => d.id === to) ?? { id: crypto.randomUUID(), name: name.trim() || 'My dashboard', cards: [], every: null }
    if (board.cards.length >= MAX_CARDS) return toast(`A dashboard holds up to ${MAX_CARDS} cards.`, 'bad')
    const next: Dashboard = { ...board, cards: [...board.cards, {
      id: crypto.randomUUID(), title: title.trim() || 'Query', connectionId, database, sql: names.length ? written! : sql, show, width: widthFor(show), ...(chart ? { chart: { config: chart, columns: set.columns.map((c) => c.name) } } : {}),
    }], ...(names.length ? { filters: { ...Object.fromEntries([...values].map(([n, v]) => [n, filterFrom(n, v)])), ...board.filters } } : {}) }
    if (!(await attempt(async () => { await api.saveDashboard(next); return true }))) return
    localStorage.setItem('dashboard', next.id)
    onClose()
    openDashboard(next)
  }
  return (
    <Modal title="Pin to a dashboard" width={440} onClose={onClose} footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={!all} onClick={() => void pin()}>Pin</button></>}>
      <form className="pin-form" onSubmit={(e) => { e.preventDefault(); if (all) void pin() }}>
        <label className="field"><span>Title</span><input autoFocus value={title} onFocus={(e) => e.target.select()} onChange={(e) => setTitle(e.target.value)} /></label>
        <div className="field"><span>Show as</span>
          <div className="segments" role="group" aria-label="Show as">
            {(['number', 'chart', 'table'] as const).map((s) => <button key={s} type="button" aria-pressed={show === s} onClick={() => setShow(s)}>{s[0]!.toUpperCase() + s.slice(1)}</button>)}
          </div>
        </div>
        {all && all.length > 0 && <label className="field"><span>Dashboard</span><select value={to} onChange={(e) => setTo(e.target.value)}>{all.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}<option value="">New dashboard</option></select></label>}
        {all && to === '' && <label className="field"><span>Name of the new dashboard</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>}
        {names.length > 0 && <p className="muted small">{names.map((n) => `:${n}`).join(' and ')} {names.length === 1 ? 'becomes a filter' : 'become filters'} on the dashboard. Cards that use the same name share its value.</p>}
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
