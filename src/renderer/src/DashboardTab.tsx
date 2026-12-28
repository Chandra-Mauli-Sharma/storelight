import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { describeRows, SENT_ROWS } from '../../shared/assistant'
import { SendTo } from './Places'
import { alertText, CARD_ROWS, chartOf, crossed, filled, filtersOf, mainValue, moveCard, numberOf, type Alert, type Dashboard, type DashboardCard, type Filter } from '../../shared/dashboard'
import { missingName } from '../../shared/sharing'
import { judge, splitStatements } from '../../shared/sql'
import { isSql, type DbErrorInfo, type Engine, type ResultSet } from '../../shared/types'
import { measures } from '../../shared/whyChange'
import { connect, formatCount } from './actions'
import { BoardWriter } from './BoardWriter'
import { ChartView } from './ChartView'
import { useCommands } from './commands'
import { ask } from './dialogs'
import { useVeil } from './veil'
import { Grid, type CellRef } from './Grid'
import { Icon } from './icons'
import { ContextMenu, type MenuItem } from './menu'
import { RepeatButton, useRepeat } from './Repeat'
import { useShown } from './shown'
import { WhyChange, type Changed } from './WhyChange'
import { api, errorInfo } from './request'
import { attempt, dropTabs, getState, newQuery, profileOf, renameDashboardTabs, setStatus, toast, useApp, type DashboardTab as Tab } from './state'

const NONE: never[] = []

/** What a card shows now. The last rows stay while the next ones are on their way. */
interface Shown {
  /** The query with its values that this came from. */
  sql: string
  set?: ResultSet
  error?: DbErrorInfo
}
const engineOf = (id: string): Engine | undefined => profileOf(id)?.engine

export function DashboardTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const inSight = useShown()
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

  /** Tells the person once when a number crosses its limit, and again after it was back. */
  const over = useRef(new Map<string, boolean>())
  const notice = (card: DashboardCard, set: ResultSet): void => {
    const value = numberOf(set.columns, set.rows)
    const is = crossed(card.alert, value)
    const was = over.current.get(card.id) ?? false
    over.current.set(card.id, is)
    if (!is || was) return
    const text = `${mainValue(set.columns, set.rows)?.text ?? ''} is ${alertText(card.alert!)}`
    const seen = document.hasFocus()
    if (seen) toast(`${card.title}: ${text}`, 'bad')
    if (!seen || card.alert!.send) void api.notify(card.title, `${text}, on ${latest.current!.name}`, latest.current!.id, seen, card.alert!.send).catch(() => {})
  }

  const runCard = async (card: DashboardCard): Promise<void> => {
    const engine = engineOf(card.connectionId)
    if (!engine || !getState().connected[card.connectionId]) return
    const ready = filled(card, engine, latest.current?.filters ?? {})
    if (!('sql' in ready)) return
    const put = (value: Omit<Shown, 'sql'>): void => {
      // Another value or query came in the meantime, so this is no longer what was asked for.
      const now = latest.current?.cards.find((c) => c.id === card.id)
      const wanted = now && filled(now, engine, latest.current?.filters ?? {})
      if (!wanted || !('sql' in wanted) || wanted.sql !== ready.sql) return
      setShown((all) => ({ ...all, [card.id]: { ...value, sql: ready.sql } }))
      if (value.set) notice(now, value.set)
    }
    // Nothing that changes data may run by itself, whatever the file with the dashboards says.
    const statements = splitStatements(ready.sql, engine)
    if (statements.length !== 1 || judge(statements[0]!.sql, engine).effect !== 'read') return put({ error: { message: 'A card can only hold one query that reads.' } })
    used.current.add(card.connectionId)
    setBusy((b) => new Set(b).add(card.id))
    try {
      const report = await api.run(card.connectionId, { tab: slot, database: card.database, script: ready.sql, maxRows: CARD_ROWS, manualCommit: false, repeated: true })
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
  useEffect(() => { if (inSight && latest.current) void read().then(setBoard, () => {}) }, [inSight])
  // What can run and has nothing to show yet, runs. That is after connecting, and for a new card.
  const waiting = (board?.cards ?? []).flatMap((card) => {
    const engine = connected[card.connectionId] && engineOf(card.connectionId)
    const ready = engine ? filled(card, engine, board?.filters ?? {}) : null
    return ready && 'sql' in ready && shown[card.id]?.sql !== ready.sql ? [{ card, sql: ready.sql }] : []
  })
  useEffect(() => { if (inSight && waiting.length && !running) void refresh(waiting.map((w) => w.card)) }, [inSight, JSON.stringify(waiting.map((w) => [w.card.id, w.sql])), running])

  const every = board?.every ?? null
  // Cards with an alert go on when nobody looks at the page. The others wait.
  const watched = (board?.cards ?? []).filter((c) => c.alert && c.show === 'number' && connected[c.connectionId])
  useRepeat(every, watched.length > 0 || (inSight && Boolean(board?.cards.some((c) => connected[c.connectionId]))), () => refresh(inSight && !document.hidden ? undefined : watched), watched.length > 0)
  useCommands({ refresh: () => void refresh() }, active)

  const rename = async (): Promise<void> => {
    const answer = await ask({ title: `Rename ${board!.name}`, confirm: 'Rename', input: { label: 'Name', value: board!.name } })
    const name = answer?.text.trim()
    if (!name || name === board!.name) return
    await change((d) => ({ ...d, name }))
    renameDashboardTabs(board!.id, name)
  }

  const grid = useRef<HTMLDivElement>(null)
  const savePdf = async (): Promise<void> => {
    const el = grid.current!
    // The page is narrower than the window, which would change how many cards fit beside each other.
    el.style.setProperty('--columns', getComputedStyle(el).gridTemplateColumns)
    // Without the empty space below the last card.
    const height = Math.max(...[...el.children].map((c) => (c as HTMLElement).offsetTop + (c as HTMLElement).offsetHeight)) - el.offsetTop + 12
    const path = await attempt(() => api.savePdf(board!.name, el.clientWidth, height + 48 + (el.parentElement!.querySelector<HTMLElement>('.board-filters')?.offsetHeight ?? 0)))
    if (path) toast('Saved', 'good')
  }
  const setAlert = async (card: DashboardCard): Promise<void> => {
    const draft: Alert = { when: card.alert?.when ?? 'above', limit: card.alert?.limit ?? '', ...(card.alert?.send ? { send: card.alert.send } : {}) }
    const answer = await ask({ title: `Alert for ${card.title}`, confirm: card.alert ? 'Save' : 'Set alert', width: 460, body: <AlertFields draft={draft} /> })
    if (!answer) return
    const limit = draft.limit.replace(/[,\s]/g, '')
    over.current.delete(card.id)
    if (!limit) return void changeCard(card.id, { alert: undefined })
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(limit)) return toast(`"${draft.limit}" is not a number.`, 'bad')
    // An alert needs the card to run by itself.
    await change((d) => ({ ...d, every: d.every ?? 60, cards: d.cards.map((c) => (c.id === card.id ? { ...c, alert: { ...draft, limit } } : c)) }))
    const set = shown[card.id]?.set
    if (set) notice({ ...card, alert: { ...draft, limit } }, set)
  }
  const editQuery = async (card: DashboardCard): Promise<void> => {
    const engine = engineOf(card.connectionId)
    if (!engine) return
    const draft = { sql: card.sql }
    if (!(await ask({ title: `Query of ${card.title}`, confirm: 'Save', width: 640, body: <QueryField draft={draft} named={engine !== 'mongodb' && engine !== 'firestore'} /> }))) return
    const statements = splitStatements(draft.sql, engine)
    if (statements.length !== 1 || judge(statements[0]!.sql, engine).effect !== 'read') return toast('A card can only hold one query that reads, so it was not changed.', 'bad')
    await changeCard(card.id, { sql: statements[0]!.sql })
  }

  if (board === undefined) return <p className="empty">Loading</p>
  if (board === null) return <div className="asleep"><Icon name="dashboard" size={28} /><strong>{tab.title}</strong><span className="muted">This dashboard was removed.</span><button onClick={() => dropTabs([tab.id])}>Close</button></div>
  const asleep = board.cards.filter((c) => profileOf(c.connectionId) && !connected[c.connectionId])
  const filters = filtersOf(board, engineOf)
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
        <button className="icon-button" aria-label="Save as PDF" title="Save as PDF" disabled={!board.cards.length} onClick={() => void savePdf()}><Icon name="download" /></button>
        <button className="quiet" disabled={!board.cards.length} onClick={() => void refresh()}><Icon name="refresh" />Refresh</button>
      </div>
      {filters.size > 0 && (
        <div className="subbar board-filters" role="group" aria-label="Filters">
          {[...filters].map(([name, filter]) => <FilterField key={name} name={name} filter={filter} onChange={(next) => void change((d) => ({ ...d, filters: { ...d.filters, [name]: next } }))} />)}
        </div>
      )}
      {!board.cards.length ? (
        <div className="empty dashboard-empty"><Icon name="dashboard" size={30} /><p><strong>Nothing here yet</strong></p><p className="muted">Run a query, then choose Pin below its result to put it here as a number, a chart or a table. Or say what you want to see, and let AI write the cards.</p><p className="dashboard-start"><button className="primary" onClick={() => newQuery()}><Icon name="plus" />New query</button><button onClick={() => setWriting(true)}><Icon name="spark" />Write with AI</button></p></div>
      ) : (
        <div className="cards-grid" ref={grid}>
          {board.cards.map((card, i) => (
            <Card key={card.id} card={card} shown={shown[card.id]} filters={board.filters ?? {}} onAlert={() => void setAlert(card)} onEdit={() => void editQuery(card)} busy={busy.has(card.id)} dragged={dragged === card.id} place={[i, board.cards.length]}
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

function FilterField({ name, filter, onChange }: { name: string; filter: Filter; onChange: (filter: Filter) => void }): ReactElement {
  const [text, setText] = useState(filter.text)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  useEffect(() => setText(filter.text), [filter.text])
  const save = (value = text): void => { if (value !== filter.text) onChange({ ...filter, text: value }) }
  const label = name.replace(/_+/g, ' ')
  return (
    <span className="board-filter">
      <label htmlFor={`filter-${name}`}>{label}</label>
      <input id={`filter-${name}`} type={filter.kind === 'date' ? 'date' : 'text'} inputMode={filter.kind === 'number' ? 'decimal' : undefined} value={text} placeholder={filter.empty ? 'NULL' : 'Enter a value'} style={{ '--chars': Math.min(30, Math.max(12, text.length + 2)) } as CSSProperties}
        onChange={(e) => { setText(e.target.value); if (filter.kind === 'date' && (e.nativeEvent as InputEvent).inputType === undefined) save(e.target.value) }} onBlur={() => save()} onKeyDown={(e) => { if (e.key === 'Enter') save() }} />
      <button className="icon-button" aria-label={`Options for ${label}`} aria-haspopup="menu" title="Options" onClick={(e) => { const { left, bottom } = e.currentTarget.getBoundingClientRect(); setMenu({ x: left, y: bottom + 4 }) }}><Icon name="more" size={14} /></button>
      {menu && <ContextMenu {...menu} close={() => setMenu(null)} items={[
        ...(['text', 'number', 'date'] as const).map((kind) => ({ label: { text: 'Text', number: 'Number', date: 'Date' }[kind], checked: filter.kind === kind, run: () => onChange({ ...filter, kind, text: kind === 'date' && !/^\d{4}-\d\d-\d\d$/.test(filter.text) ? '' : filter.text }) })), 'line',
        { label: 'Wait for a value', checked: !filter.empty, run: () => onChange({ kind: filter.kind, text: filter.text }) },
        { label: 'Send NULL when empty', checked: Boolean(filter.empty), run: () => onChange({ ...filter, empty: true }) },
      ]} />}
    </span>
  )
}

function AlertFields({ draft }: { draft: Alert }): ReactElement {
  const [, redraw] = useState(0)
  const set = (part: Partial<Alert>): void => { Object.assign(draft, part); redraw((n) => n + 1) }
  return (
    <div className="pin-form">
      <div className="board-place">
        <label className="field"><span>Tell me when it is</span><select value={draft.when} onChange={(e) => set({ when: e.target.value as Alert['when'] })}><option value="above">above</option><option value="below">below</option></select></label>
        <label className="field"><span>This number</span><input autoFocus inputMode="decimal" value={draft.limit} placeholder="Empty for no alert" onChange={(e) => set({ limit: e.target.value })} /></label>
      </div>
      <SendTo to={draft.send} onChange={(send) => set({ send })} />
      <p className="muted small">The card is checked each time the dashboard repeats, also when you look at something else. This needs Storelight to be open, with this dashboard in a tab and its database connected.</p>
    </div>
  )
}

const WHY = 'Why does this look the way it does? Say what stands out, and what explains it.'

function WhyFields({ draft, rows }: { draft: { text: string; rows: boolean }; rows: number }): ReactElement {
  const [, redraw] = useState(0)
  const set = (part: Partial<typeof draft>): void => { Object.assign(draft, part); redraw((n) => n + 1) }
  return (
    <div className="pin-form">
      <textarea aria-label="Question" autoFocus rows={3} value={draft.text} placeholder={WHY} onChange={(e) => set({ text: e.target.value })} />
      <label className="check"><input type="checkbox" checked={draft.rows} onChange={(e) => set({ rows: e.target.checked })} />Also send the {rows === 1 ? 'row' : `${formatCount(rows)} rows`} it shows</label>
      <p className="muted small">The answer opens in a query tab. When Ask AI may run queries on this connection, it also looks at the data behind the card.</p>
    </div>
  )
}

function QueryField({ draft, named }: { draft: { sql: string }; named: boolean }): ReactElement {
  const [text, setText] = useState(draft.sql)
  return (
    <div className="pin-form">
      <textarea className="card-query" aria-label="Query" autoFocus spellCheck={false} rows={9} value={text} onChange={(e) => { setText(e.target.value); draft.sql = e.target.value }} />
      {named && <p className="muted small">Write a name such as <code>:city</code> where a value goes, and it becomes a filter above the cards. Cards that use the same name share its value.</p>}
    </div>
  )
}

function Card({ card, shown, filters, onAlert, onEdit, busy, dragged, place, onDrag, onOver, onDrop, onMove, onChange, onRefresh, onConnect, onRemove }: {
  card: DashboardCard
  shown: Shown | undefined
  filters: Record<string, Filter>
  onAlert: () => void
  onEdit: () => void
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
  const [explaining, setExplaining] = useState<Changed | null>(null)
  const [selection, setSelection] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const set = shown?.set
  const config = useMemo(() => (set && card.show === 'chart' && set.columns.length ? chartOf(card, set.columns, set.rows) : null), [set, card])
  const veil = useVeil(set?.columns ?? NONE, set?.rows ?? NONE)
  const value = set && card.show === 'number' ? mainValue(set.columns, set.rows) : null
  const ready = profile ? filled(card, profile.engine, filters) : null
  const alarm = Boolean(set && card.show === 'number' && crossed(card.alert, numberOf(set.columns, set.rows)))
  const rename = async (): Promise<void> => {
    const title = (await ask({ title: `Rename ${card.title}`, confirm: 'Rename', input: { label: 'Title', value: card.title } }))?.text.trim()
    if (title) onChange({ title: title.slice(0, 200) })
  }
  const askWhy = async (): Promise<void> => {
    if (!set || !ready || !('sql' in ready)) return
    const { sql } = ready
    const draft = { text: '', rows: true }
    if (!(await ask({ title: `Ask AI about ${card.title}`, confirm: 'Ask', width: 520, body: <WhyFields draft={draft} rows={Math.min(set.rows.length, SENT_ROWS)} /> }))) return
    newQuery({
      title: card.title, sql: card.sql, connectionId: card.connectionId, database: card.database,
      question: { text: draft.text.trim() || WHY, sql, extra: `This is the card "${card.title}" of a dashboard.${draft.rows ? ` ${describeRows(set)}` : ''}` },
    })
  }
  const items: MenuItem[] = [
    { label: 'Refresh', disabled: !online || busy, run: onRefresh },
    { label: 'Open the query', disabled: !profile, run: () => newQuery({ title: card.title, sql: card.sql, connectionId: card.connectionId, database: card.database }) },
    { label: 'Edit the query', disabled: !profile, run: onEdit },
    { label: 'Ask AI about this', disabled: !set || !ready || !('sql' in ready), run: () => void askWhy() },
    ...(isSql(profile?.engine) && set && measures(set.columns).length ? [{ label: 'Explain a change', disabled: !ready || !('sql' in ready), run: () => { if (ready && 'sql' in ready) setExplaining({ connection: card.connectionId, database: card.database, sql: ready.sql, set }) } }] : []),
    { label: 'Rename', run: () => void rename() },
    ...(card.show === 'number' ? [{ label: card.alert ? 'Change the alert' : 'Set an alert', run: onAlert }] : []), 'line',
    ...(['number', 'chart', 'table'] as const).map((show) => ({ label: `Show as ${show === 'number' ? 'a number' : show === 'chart' ? 'a chart' : 'a table'}`, checked: card.show === show, run: () => onChange({ show }) })),
    ...(card.show === 'chart' ? [{ label: drawing ? 'Hide the chart options' : 'Change the chart', run: () => setDrawing(!drawing) }] : []), 'line',
    ...(['narrow', 'half', 'full'] as const).map((width) => ({ label: { narrow: 'A quarter of the width', half: 'Half the width', full: 'The whole width' }[width], checked: card.width === width, run: () => onChange({ width }) })), 'line',
    { label: 'Move back', disabled: place[0] === 0, run: () => onMove(-1) },
    { label: 'Move forward', disabled: place[0] === place[1] - 1, run: () => onMove(1) }, 'line',
    { label: 'Remove', danger: true, run: onRemove },
  ]
  return (
    <section className="board-card" aria-label={card.title} aria-busy={busy} data-show={card.show} data-width={card.width} data-tall={drawing && card.show === 'chart' ? '' : undefined} data-dragged={dragged ? '' : undefined} data-alarm={alarm ? '' : undefined}
      onDragOver={(e) => { e.preventDefault(); onOver() }} onDrop={(e) => e.preventDefault()}>
      <header draggable onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', card.title); onDrag(card.id) }} onDragEnd={() => { onDrag(null); onDrop() }}
        onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }) }}>
        <strong title={card.title}>{card.title}</strong>
        <span className="muted" data-env={profile?.environment} title={card.database}>{profile?.name}</span>
        <span className="grow" />
        {busy && <span className="spinner" />}
        {card.alert && card.show === 'number' && <span className="card-alert" role="img" aria-label={`Alert when ${alertText(card.alert)}`} title={`Alert when ${alertText(card.alert)}`}><Icon name="bell" size={14} /></span>}
        <button className="icon-button" aria-label={`Options for ${card.title}`} aria-haspopup="menu" title="Options" onClick={(e) => { const { right, bottom } = e.currentTarget.getBoundingClientRect(); setMenu({ x: right - 190, y: bottom + 4 }) }}><Icon name="more" /></button>
      </header>
      {!profile ? <p className="empty">{missingName(card.connectionId) ? `Add a connection named “${missingName(card.connectionId)}”, then open this dashboard again.` : 'Its connection was removed.'}</p>
        : ready && 'problem' in ready ? <p className="empty">{ready.problem}</p>
        : shown?.error ? <p className="empty bad" role="alert">{shown.error.message}</p>
        : !set ? <div className="empty">{online ? 'Loading' : <><p>Not connected</p><button disabled={connecting} onClick={onConnect}>{connecting ? 'Connecting' : 'Connect'}</button></>}</div>
        : card.show === 'number' ? (value ? <div className="big-number" title={value.text ?? 'NULL'}><span data-long={(value.text?.length ?? 0) > 12 ? '' : undefined}>{value.text ?? 'NULL'}</span><small className="muted">{value.name}</small></div> : <p className="empty">No rows</p>)
        : !set.rows.length ? <p className="empty">No rows</p>
        : config ? <ChartView set={set} config={config} plain={!drawing} onChange={(next) => onChange({ chart: { config: next, columns: set.columns.map((c) => c.name) } })} />
        : <div className="with-inspector"><Grid engine={profile.engine} columns={veil.columns} rows={veil.rows} personal={veil.kinds} selection={selection} onSelect={setSelection} hidden={hidden} onHide={setHidden} /></div>}
      {set?.truncated && card.show !== 'number' && <p className="card-note muted">Only the first {formatCount(CARD_ROWS)} rows</p>}
      {menu && <ContextMenu {...menu} items={items} close={() => setMenu(null)} />}
      {explaining && <WhyChange about={explaining} onClose={() => setExplaining(null)} />}
    </section>
  )
}
