import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { CARD_ROWS, chartOf, mainValue, moveCard, type Dashboard, type DashboardCard } from '../../shared/dashboard'
import { judge, splitStatements } from '../../shared/sql'
import type { DbErrorInfo, ResultSet } from '../../shared/types'
import { connect, formatCount } from './actions'
import { BoardWriter } from './BoardWriter'
import { ChartView } from './ChartView'
import { useCommands } from './commands'
import { ask } from './dialogs'
import { Grid, type CellRef } from './Grid'
import { Icon } from './icons'
import { ContextMenu, type MenuItem } from './menu'
import { RepeatButton, useRepeat } from './Repeat'
import { api, errorInfo } from './request'
import { attempt, dropTabs, getState, newQuery, profileOf, renameDashboardTabs, setStatus, useApp, type DashboardTab as Tab } from './state'

/** What a card shows now. The last rows stay while the next ones are on their way. */
interface Shown { set?: ResultSet; error?: DbErrorInfo }

export function DashboardTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const [board, setBoard] = useState<Dashboard | null | undefined>(undefined)
  const [shown, setShown] = useState<Record<string, Shown>>({})
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const [at, setAt] = useState<number | null>(null)
  const [dragged, setDragged] = useState<string | null>(null)
  const connected = useApp((s) => s.connected)
  const latest = useRef(board)
  latest.current = board
  const working = useRef(false)
  const [running, setRunning] = useState(false)
  const [writing, setWriting] = useState(false)
  const used = useRef(new Set<string>())
  const slot = `${tab.id}:cards`

  const read = async (): Promise<Dashboard | null> => (await api.dashboards()).find((d) => d.id === tab.dashboardId) ?? null
  /** Reads the newest version first, because a card may have been added from a query tab. */
  const change = (next: (d: Dashboard) => Dashboard): Promise<unknown> => attempt(async () => {
    const now = await read()
    if (!now) return
    const saved = next(now)
    await api.saveDashboard(saved)
    setBoard(saved)
  })
  const changeCard = (id: string, part: Partial<DashboardCard>): Promise<unknown> => change((d) => ({ ...d, cards: d.cards.map((c) => (c.id === id ? { ...c, ...part } : c)) }))

  const runCard = async (card: DashboardCard): Promise<void> => {
    const engine = profileOf(card.connectionId)?.engine
    if (!engine || !getState().connected[card.connectionId]) return
    const put = (value: Shown): void => setShown((all) => ({ ...all, [card.id]: value }))
    // Nothing that changes data may run by itself, whatever the file with the dashboards says.
    const statements = splitStatements(card.sql, engine)
    if (statements.length !== 1 || judge(statements[0]!.sql, engine).effect !== 'read') return put({ error: { message: 'A card can only hold one query that reads.' } })
    used.current.add(card.connectionId)
    setBusy((b) => new Set(b).add(card.id))
    try {
      const report = await api.run(card.connectionId, { tab: slot, database: card.database, script: card.sql, maxRows: CARD_ROWS, manualCommit: false, repeated: true })
      const outcome = report.outcomes[0]
      const set = outcome?.results.find((r) => r.columns.length)
      put(outcome?.error ? { error: outcome.error } : set ? { set } : { error: { message: 'This query returned no table.' } })
    } catch (error) {
      put({ error: errorInfo(error) })
    } finally {
      setBusy((b) => { const next = new Set(b); next.delete(card.id); return next })
    }
  }
  /** Each connection runs its cards one after the other, and the connections do not wait for each other. */
  const refresh = async (only?: DashboardCard[]): Promise<void> => {
    if (working.current) return
    const cards = only ?? latest.current?.cards ?? []
    working.current = true
    setRunning(true)
    setStatus(tab.id, { running: true })
    try {
      const groups = Map.groupBy(cards, (c) => c.connectionId)
      await Promise.all([...groups.values()].map(async (group) => { for (const card of group) await runCard(card) }))
      if (cards.some((c) => getState().connected[c.connectionId])) setAt(Date.now())
    } finally {
      working.current = false
      setRunning(false)
      setStatus(tab.id, { running: false })
    }
  }
  const connectAll = async (cards: DashboardCard[]): Promise<void> => {
    // One at a time, because each may ask for a password.
    for (const id of new Set(cards.map((c) => c.connectionId))) if (profileOf(id)) await connect(id)
  }

  useEffect(() => {
    void attempt(read).then(async (found) => {
      setBoard(found ?? null)
      // A tab from the last time connects to nothing by itself.
      if (found && tab.fresh) await connectAll(found.cards)
    })
    return () => { for (const id of used.current) void api.closeTab(id, slot).catch(() => {}) }
  }, [])
  // Cards that were added elsewhere are there when the tab comes back to the front.
  useEffect(() => { if (active && latest.current) void read().then(setBoard, () => {}) }, [active])
  // What can run and has nothing to show yet, runs. That is after connecting, and for a new card.
  const waiting = (board?.cards ?? []).filter((c) => connected[c.connectionId] && !shown[c.id])
  useEffect(() => { if (active && waiting.length && !running) void refresh(waiting) }, [active, waiting.map((c) => c.id).join(), running])

  const every = board?.every ?? null
  useRepeat(every, active && Boolean(board?.cards.some((c) => connected[c.connectionId])), () => refresh())
  useCommands({ refresh: () => void refresh() }, active)

  const rename = async (): Promise<void> => {
    const answer = await ask({ title: `Rename ${board!.name}`, confirm: 'Rename', input: { label: 'Name', value: board!.name } })
    const name = answer?.text.trim()
    if (!name || name === board!.name) return
    await change((d) => ({ ...d, name }))
    renameDashboardTabs(board!.id, name)
  }

  if (board === undefined) return <p className="empty">Loading</p>
  if (board === null) return <div className="asleep"><Icon name="dashboard" size={28} /><strong>{tab.title}</strong><span className="muted">This dashboard was removed.</span><button onClick={() => dropTabs([tab.id])}>Close</button></div>
  const asleep = board.cards.filter((c) => profileOf(c.connectionId) && !connected[c.connectionId])
  return (
    <div className="tab-body dashboard">
      <div className="toolbar">
        <h2>{board.name}</h2>
        <button className="icon-button" aria-label="Rename this dashboard" title="Rename" onClick={() => void rename()}><Icon name="edit" size={14} /></button>
        <span className="grow" />
        {at !== null && <span className="muted">Updated {new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>}
        {asleep.length > 0 && <button className="primary" onClick={() => void connectAll(asleep)}>Connect</button>}
        <button className="quiet" onClick={() => setWriting(true)}><Icon name="spark" />Write with AI</button>
        <RepeatButton below every={every} setEvery={(next) => void change((d) => ({ ...d, every: next }))} title="Run every card again every few seconds or minutes, while this tab is in front" />
        <button className="quiet" disabled={!board.cards.length} onClick={() => void refresh()}><Icon name="refresh" />Refresh</button>
      </div>
      {!board.cards.length ? (
        <div className="empty dashboard-empty"><Icon name="dashboard" size={30} /><p><strong>Nothing here yet</strong></p><p className="muted">Run a query, then choose Pin below its result to put it here as a number, a chart or a table. Or say what you want to see, and let AI write the cards.</p><p className="dashboard-start"><button className="primary" onClick={() => newQuery()}><Icon name="plus" />New query</button><button onClick={() => setWriting(true)}><Icon name="spark" />Write with AI</button></p></div>
      ) : (
        <div className="cards-grid">
          {board.cards.map((card, i) => (
            <Card key={card.id} card={card} shown={shown[card.id]} busy={busy.has(card.id)} dragged={dragged === card.id} place={[i, board.cards.length]}
              onDrag={setDragged} onOver={() => { if (dragged && dragged !== card.id) setBoard({ ...board, cards: moveCard(board.cards, dragged, card.id) }) }}
              onDrop={() => { const order = latest.current!.cards.map((c) => c.id); void change((d) => ({ ...d, cards: d.cards.toSorted((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) })) }}
              onMove={(by) => void change((d) => ({ ...d, cards: moveCard(d.cards, card.id, d.cards[d.cards.findIndex((c) => c.id === card.id) + by]?.id ?? '') }))}
              onChange={(part) => void changeCard(card.id, part)} onRefresh={() => void refresh([card])} onConnect={() => void connectAll([card])}
              onRemove={() => void ask({ title: `Remove ${card.title}?`, body: <p>Only the card goes away. Nothing changes in the database.</p>, confirm: 'Remove', danger: true }).then((yes) => yes && change((d) => ({ ...d, cards: d.cards.filter((c) => c.id !== card.id) })))} />
          ))}
        </div>
      )}
      {writing && <BoardWriter board={board} onClose={() => setWriting(false)} onAdd={(cards) => change((d) => ({ ...d, cards: [...d.cards, ...cards] }))} />}
    </div>
  )
}

function Card({ card, shown, busy, dragged, place, onDrag, onOver, onDrop, onMove, onChange, onRefresh, onConnect, onRemove }: {
  card: DashboardCard
  shown: Shown | undefined
  busy: boolean
  dragged: boolean
  place: [number, number]
  onDrag: (id: string | null) => void
  onOver: () => void
  onDrop: () => void
  onMove: (by: number) => void
  onChange: (part: Partial<DashboardCard>) => void
  onRefresh: () => void
  onConnect: () => void
  onRemove: () => void
}): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === card.connectionId))
  const online = useApp((s) => Boolean(s.connected[card.connectionId]))
  const connecting = useApp((s) => Boolean(s.connecting[card.connectionId]))
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [drawing, setDrawing] = useState(false)
  const [selection, setSelection] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const set = shown?.set
  const config = useMemo(() => (set && card.show === 'chart' && set.columns.length ? chartOf(card, set.columns, set.rows) : null), [set, card])
  const value = set && card.show === 'number' ? mainValue(set.columns, set.rows) : null
  const rename = async (): Promise<void> => {
    const title = (await ask({ title: `Rename ${card.title}`, confirm: 'Rename', input: { label: 'Title', value: card.title } }))?.text.trim()
    if (title) onChange({ title: title.slice(0, 200) })
  }
  const items: MenuItem[] = [
    { label: 'Refresh', disabled: !online || busy, run: onRefresh },
    { label: 'Open the query', disabled: !profile, run: () => newQuery({ title: card.title, sql: card.sql, connectionId: card.connectionId, database: card.database }) },
    { label: 'Rename', run: () => void rename() }, 'line',
    ...(['number', 'chart', 'table'] as const).map((show) => ({ label: `Show as ${show === 'number' ? 'a number' : show === 'chart' ? 'a chart' : 'a table'}`, checked: card.show === show, run: () => onChange({ show }) })),
    ...(card.show === 'chart' ? [{ label: drawing ? 'Hide the chart options' : 'Change the chart', run: () => setDrawing(!drawing) }] : []), 'line',
    ...(['narrow', 'half', 'full'] as const).map((width) => ({ label: { narrow: 'A quarter of the width', half: 'Half the width', full: 'The whole width' }[width], checked: card.width === width, run: () => onChange({ width }) })), 'line',
    { label: 'Move back', disabled: place[0] === 0, run: () => onMove(-1) },
    { label: 'Move forward', disabled: place[0] === place[1] - 1, run: () => onMove(1) }, 'line',
    { label: 'Remove', danger: true, run: onRemove },
  ]
  return (
    <section className="board-card" aria-label={card.title} aria-busy={busy} data-show={card.show} data-width={card.width} data-tall={drawing && card.show === 'chart' ? '' : undefined} data-dragged={dragged ? '' : undefined}
      onDragOver={(e) => { e.preventDefault(); onOver() }} onDrop={(e) => e.preventDefault()}>
      <header draggable onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', card.title); onDrag(card.id) }} onDragEnd={() => { onDrag(null); onDrop() }}
        onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }) }}>
        <strong title={card.title}>{card.title}</strong>
        <span className="muted" data-env={profile?.environment} title={card.database}>{profile?.name}</span>
        <span className="grow" />
        {busy && <span className="spinner" />}
        <button className="icon-button" aria-label={`Options for ${card.title}`} aria-haspopup="menu" title="Options" onClick={(e) => { const { right, bottom } = e.currentTarget.getBoundingClientRect(); setMenu({ x: right - 190, y: bottom + 4 }) }}><Icon name="more" /></button>
      </header>
      {!profile ? <p className="empty">Its connection was removed.</p>
        : shown?.error ? <p className="empty bad" role="alert">{shown.error.message}</p>
        : !set ? <div className="empty">{online ? 'Loading' : <><p>Not connected</p><button disabled={connecting} onClick={onConnect}>{connecting ? 'Connecting' : 'Connect'}</button></>}</div>
        : card.show === 'number' ? (value ? <div className="big-number" title={value.text ?? 'NULL'}><span data-long={(value.text?.length ?? 0) > 12 ? '' : undefined}>{value.text ?? 'NULL'}</span><small className="muted">{value.name}</small></div> : <p className="empty">No rows</p>)
        : !set.rows.length ? <p className="empty">No rows</p>
        : config ? <ChartView set={set} config={config} plain={!drawing} onChange={(next) => onChange({ chart: { config: next, columns: set.columns.map((c) => c.name) } })} />
        : <div className="with-inspector"><Grid engine={profile.engine} columns={set.columns} rows={set.rows} selection={selection} onSelect={setSelection} hidden={hidden} onHide={setHidden} /></div>}
      {set?.truncated && card.show !== 'number' && <p className="card-note muted">Only the first {formatCount(CARD_ROWS)} rows</p>}
      {menu && <ContextMenu {...menu} items={items} close={() => setMenu(null)} />}
    </section>
  )
}
