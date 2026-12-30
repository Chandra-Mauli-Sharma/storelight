import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { isFile, type AiStatus, type DbObject, type HistoryEntry, type ProfileSummary, type SavedTab } from '../../shared/types'
import { ActivityTab } from './ActivityTab'
import { DebugTab } from './DebugTab'
import { LiveTab } from './LiveTab'
import { DescribeTab } from './DescribeTab'
import { askApproval, McpTab } from './AiAccess'
import { BringDialog } from './BringDialog'
import { MoveInDialog, MoveOutDialog } from './MoveDialog'
import { FoundDialog } from './FoundDialog'
import { RehearseDialog } from './Rehearse'
import { closeTabs, connect, forgetConnection, openFile, openSample, ownWindow, queryFiles, reopenTab, toOwnWindow } from './actions'
import { sendCommand, useCommands } from './commands'
import { PhoneDialog } from './PhoneDialog'
import { loadPlugins, PluginsDialog } from './plugins'
import { keepLanguage } from './words'
import { CompareRowsTab } from './CompareRowsTab'
import { CompareTab } from './CompareTab'
import { FindTab } from './FindTab'
import { ConnectionDialog } from './ConnectionDialog'
import { CheckupTab } from './CheckupTab'
import { MigrationsTab } from './MigrationsTab'
import { PeopleTab } from './PeopleTab'
import { loadSnippets } from './snippets'
import { Shown } from './shown'
import { VeilChip } from './veil'
import { DashboardTab } from './DashboardTab'
import { DashboardsDialog } from './Dashboards'
import { NotebookTab } from './NotebookTab'
import { NotebooksDialog } from './Notebooks'
import { askTool } from './AskTools'
import { SchedulesDialog } from './Schedules'
import { DiagramTab } from './DiagramTab'
import { ask, Questions } from './dialogs'
import { Icon, type IconName } from './icons'
import { HistoryDialog, Palette, SavedQueriesDialog, SettingsDialog } from './panels'
import { ContextMenu, type MenuItem } from './menu'
import { QueryTab } from './QueryTab'
import { api } from './request'
import { KeysFor, keysText, shortcutOf, ShortcutsDialog } from './shortcuts'
import { EngineTile, Sidebar } from './Sidebar'
import { attempt, dismissToast, getState, newQuery, openMcp, objectsKey, openDashboard, openNotebook, setState, toast, useApp, type Tab } from './state'
import { TableTab } from './TableTab'
import { APP_ONLY, inTeam, loadTeam, mustAsk, onPhone, openTeam } from './team'
import { AskTeamDialog, SharingDialogs, TeamTab } from './TeamTab'
import { UsersTab } from './UsersTab'

type Dialog = { type: 'connection'; profile: ProfileSummary | null; copied?: ProfileSummary } | { type: 'bring' | 'move-out' | 'move-in' | 'found' | 'settings' | 'history' | 'saved-queries' | 'go-to' | 'shortcuts' | 'dashboards' | 'notebooks' | 'schedules' | 'plugins' | 'phone' } | null

export function App(): ReactElement {
  const [ready, setReady] = useState(false)
  const tabs = useApp((s) => s.tabs)
  const rehearsing = useApp((s) => s.rehearsing)
  const team = useApp((s) => s.team)
  const activeTab = useApp((s) => s.activeTab)
  const beside = useApp((s) => s.beside)
  const profiles = useApp((s) => s.profiles)
  const connected = useApp((s) => s.connected)
  const objects = useApp((s) => s.objects)
  const settings = useApp((s) => s.settings)
  const status = useApp((s) => s.status)
  const toasts = useApp((s) => s.toasts)
  const [dialog, setDialog] = useState<Dialog>(null)
  const editing = useApp((s) => s.editing)
  useEffect(() => {
    if (!editing) return
    setState({ editing: null })
    const profile = getState().profiles.find((p) => p.id === editing)
    if (profile) setDialog({ type: 'connection', profile })
  }, [editing])
  const [sidebar, setSidebar] = useState(() => Number(localStorage.getItem('sidebar')) || 268)
  const [hidden, setHidden] = useState(() => onPhone() || ownWindow || localStorage.getItem('sidebar-hidden') === 'yes')
  useEffect(() => { localStorage.setItem('sidebar', String(sidebar)); if (!onPhone() && !ownWindow) localStorage.setItem('sidebar-hidden', hidden ? 'yes' : 'no') }, [sidebar, hidden])
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const [dragged, setDragged] = useState<string | null>(null)

  useEffect(() => {
    void attempt(async () => {
      const [list, saved, stored, start] = await Promise.all([api.listProfiles(), api.getSettings(), api.getTabs(), ownWindow ? api.windowStart() : null])
      const restored = stored.filter((t) => !t.table || list.some((p) => p.id === t.connectionId)).map((t): Tab => {
        if (t.table) return { type: 'table', id: t.id, title: t.title, connectionId: t.connectionId!, database: t.database ?? '', schema: t.table.schema, table: t.table.name, filters: t.table.filters }
        if (t.dashboard) return { type: 'dashboard', id: t.id, title: t.title, connectionId: null, database: '', dashboardId: t.dashboard }
        if (t.notebook) return { type: 'notebook', id: t.id, title: t.title, connectionId: null, database: '', notebookId: t.notebook }
        const known = list.some((p) => p.id === t.connectionId)
        return { type: 'query', id: t.id, title: t.title, sql: t.sql, connectionId: known ? t.connectionId : null, database: known ? (t.database ?? '') : '', filePath: t.filePath, ...(t.whole ? { whole: true } : {}) }
      })
      // The words are chosen before the settings are here, so a page that does not know the language yet starts once more.
      if (keepLanguage(saved.language)) return location.reload()
      if (start) return setState({ profiles: list, settings: saved, connected: start.connected, tabs: start.tabs as Tab[], activeTab: (start.tabs[0] as Tab | undefined)?.id ?? null })
      setState({ profiles: list, settings: saved, tabs: restored, activeTab: (restored.find((t) => stored.some((s) => s.id === t.id && s.active)) ?? restored[0])?.id ?? null, beside: restored.length > 1 ? (restored.find((t) => stored.some((s) => s.id === t.id && s.beside))?.id ?? null) : null })
    }).finally(() => setReady(true))
  }, [])
  useEffect(() => { if (ready) window.bridge.ready() }, [ready])
  useEffect(() => window.bridge.onMenu((c) => { if (!inTeam || !APP_ONLY.has(c)) sendCommand(c) }), [])
  useEffect(() => { if (inTeam) { void loadTeam(); return window.bridge.onTeam!(() => void loadTeam()) } }, [])
  const [ai, setAi] = useState<AiStatus | null>(null)
  useEffect(() => {
    void loadSnippets().catch(() => {})
    void loadPlugins().catch(() => {})
    void attempt(() => api.aiStatus()).then((s) => s && setAi(s))
    const stop = [
      window.bridge.onAiChanged(setAi),
      window.bridge.onApproval(askApproval),
      window.bridge.onToolQuestion(askTool),
      window.bridge.onOpenSchedules(() => setDialog({ type: 'schedules' })),
      window.bridge.onOpenDashboard((id) => void attempt(() => api.dashboards()).then((all) => { const found = all?.find((d) => d.id === id); if (found) openDashboard(found) })),
      window.bridge.onOpenNotebook((id) => void attempt(() => api.notebooks()).then((all) => { const found = all?.find((n) => n.id === id); if (found) openNotebook(found) })),
      window.bridge.onOpenQuery((q) => { newQuery(q); toast('An AI tool opened a query for you to check') }),
    ]
    return () => stop.forEach((s) => s())
  }, [])

  useEffect(() => {
    if (!window.bridge.onElsewhere) return
    const stop = [
      window.bridge.onElsewhere(({ settings: chosen, profiles: changed, connected: opened, gone }) => {
        if (chosen) { if (keepLanguage(chosen.language)) return location.reload(); setState({ settings: chosen }) }
        if (changed) void api.listProfiles().then((all) => setState({ profiles: all }), () => {})
        if (opened) setState((s) => ({ connected: { ...s.connected, [opened[0]]: opened[1] } }))
        if (gone) forgetConnection(gone)
      }),
      window.bridge.onTabsBack!((back) => setState((s) => {
        const more = (back as Tab[]).filter((t) => !s.tabs.some((x) => x.id === t.id))
        return { tabs: [...s.tabs, ...more], activeTab: more[0]?.id ?? s.activeTab }
      })),
    ]
    return () => stop.forEach((s) => s())
  }, [])
  // The app knows what each window holds, so that nothing is lost when one closes.
  const heldBefore = useRef('')
  useEffect(() => {
    if (!ready || !window.bridge.onTabsBack) return
    const busy = [...new Set(tabs.filter((t) => { const s = status[t.id]; return s && (s.edits > 0 || s.transaction || s.running) }).flatMap((t) => t.connectionId ?? []))]
    const held = tabs.map((t) => (t.type === 'query' ? { ...t, question: undefined, runs: undefined } : t))
    const text = JSON.stringify([ownWindow ? held : [], busy])
    if (text === heldBefore.current) return
    heldBefore.current = text
    void api.keepWindow(ownWindow ? held : [], busy).catch(() => {})
  }, [tabs, status, ready])

  const [newer, setNewer] = useState<string | null>(null)
  useEffect(() => {
    if (!ready) return
    if (!settings.checkUpdates || ownWindow) return setNewer(null)
    const look = (): void => void api.newerVersion().then((v) => v && setNewer(v), () => {})
    look()
    const timer = setInterval(look, 24 * 3600_000)
    return () => clearInterval(timer)
  }, [ready, settings.checkUpdates])

  // Tabs are saved as they change, and query text as it is typed, so quitting or crashing never loses it.
  const lastSaved = useRef('')
  useEffect(() => {
    if (!ready) return
    const timer = setTimeout(() => {
      const list = tabs.flatMap((t): SavedTab[] => (t.type === 'query' ? [{ id: t.id, title: t.title, sql: t.sql, connectionId: t.connectionId, filePath: t.filePath, database: t.database, ...(t.whole ? { whole: true } : {}), ...(t.id === activeTab ? { active: true } : {}) }]
        : t.type === 'table' ? [{ id: t.id, title: t.title, sql: '', connectionId: t.connectionId, filePath: null, database: t.database, table: { schema: t.schema, name: t.table, filters: t.filters ?? [] }, ...(t.id === activeTab ? { active: true } : {}) }]
        : t.type === 'dashboard' ? [{ id: t.id, title: t.title, sql: '', connectionId: null, filePath: null, dashboard: t.dashboardId, ...(t.id === activeTab ? { active: true } : {}) }]
        : t.type === 'notebook' ? [{ id: t.id, title: t.title, sql: '', connectionId: null, filePath: null, notebook: t.notebookId, ...(t.id === activeTab ? { active: true } : {}) }] : []))
      for (const t of list) if (t.id === beside) t.beside = true
      const text = JSON.stringify(list)
      if (text === lastSaved.current) return
      lastSaved.current = text
      void attempt(() => api.saveTabs(list))
    }, 500)
    return () => clearTimeout(timer)
  }, [tabs, activeTab, beside, ready])

  useEffect(() => { Object.assign(document.documentElement.dataset, { theme: settings.theme, color: settings.color }) }, [settings.theme, settings.color])

  const current = tabs.find((t) => t.id === activeTab)
  // The tab at the right stays there. At the left is the last other one that was active.
  const right = tabs.length > 1 ? tabs.find((t) => t.id === beside) : undefined
  const recent = useRef<string[]>([])
  if (activeTab && recent.current[0] !== activeTab) recent.current = [activeTab, ...recent.current.filter((id) => id !== activeTab)].slice(0, 50)
  const before = recent.current.find((id) => id !== right?.id && tabs.some((t) => t.id === id))
  const left = right ? (tabs.find((t) => t.id === before) ?? tabs.find((t) => t !== right)) : current
  const openBeside = (id: string): void => setState({ beside: id, activeTab: id })
  const focusPane = (id: string): void => { if (getState().activeTab !== id && !document.querySelector('dialog[open]')) setState({ activeTab: id }) }
  const panes = useRef<HTMLDivElement>(null)
  const [overSide, setOverSide] = useState(false)
  const [share, setShare] = useState(() => Number(localStorage.getItem('panes')) || 50)
  useEffect(() => localStorage.setItem('panes', String(share)), [share])
  const resizePanes = (): void => {
    const { left: from, width } = panes.current!.getBoundingClientRect()
    const move = (e: PointerEvent): void => setShare(Math.round(Math.max(20, Math.min(80, ((e.clientX - from) / width) * 100)) * 10) / 10)
    const up = (): void => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const step = (by: number): void => {
    if (dialog || !tabs.length) return
    setState({ activeTab: tabs[(tabs.findIndex((t) => t.id === activeTab) + by + tabs.length) % tabs.length]!.id })
  }
  useEffect(() => {
    const pick = (e: KeyboardEvent): void => {
      if (!(window.bridge.platform === 'darwin' ? e.metaKey : e.ctrlKey) || e.altKey || e.shiftKey || !/^[1-9]$/.test(e.key) || document.querySelector('dialog[open]')) return
      const all = getState().tabs
      // As in a browser, 9 is the last tab.
      const tab = e.key === '9' ? all.at(-1) : all[Number(e.key) - 1]
      if (!tab) return
      e.preventDefault()
      setState({ activeTab: tab.id })
    }
    /** Select All belongs to the field or the rows in use, and not to the words of the app. */
    const selectAll = (e: KeyboardEvent): void => {
      const at = e.target as HTMLElement
      if ((window.bridge.platform === 'darwin' ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a' && !at.isContentEditable && !at.matches('input, textarea')) e.preventDefault()
    }
    window.addEventListener('keydown', pick)
    window.addEventListener('keydown', selectAll)
    return () => { window.removeEventListener('keydown', pick); window.removeEventListener('keydown', selectAll) }
  }, [])
  /** Puts the tab that is being dragged in the place of another. */
  const moveTab = (to: string): void => {
    if (!dragged || dragged === to) return
    const next = tabs.filter((t) => t.id !== dragged)
    const from = tabs.findIndex((t) => t.id === dragged)
    const at = tabs.findIndex((t) => t.id === to)
    next.splice(next.findIndex((t) => t.id === to) + (from < at ? 1 : 0), 0, tabs[from]!)
    setState({ tabs: next })
  }
  const menuOf = (t: Tab): MenuItem[] => {
    const others = tabs.filter((x) => x.id !== t.id).map((x) => x.id)
    const after = tabs.slice(tabs.indexOf(t) + 1).map((x) => x.id)
    return [
      ...(t.type === 'query' ? [{ label: 'Duplicate', run: () => newQuery({ title: `${t.title} copy`, sql: t.sql, connectionId: t.connectionId, database: t.database }) }, 'line' as const] : []),
      right?.id === t.id ? { label: 'Back to one side', run: () => setState({ beside: null }) } : { label: 'Show at the side', disabled: tabs.length < 2, run: () => openBeside(t.id) },
      ...(window.bridge.onTabsBack ? [{ label: 'Move to a new window', disabled: ownWindow && tabs.length === 1, run: () => void toOwnWindow(t.id) }] : []), 'line' as const,
      { label: 'Close', run: () => void closeTabs([t.id]) },
      { label: 'Close others', disabled: !others.length, run: () => void closeTabs(others) },
      { label: 'Close tabs to the right', disabled: !after.length, run: () => void closeTabs(after) },
      { label: 'Close all', run: () => void closeTabs(tabs.map((x) => x.id)) },
    ]
  }
  const newConnection = (): void => { if (!inTeam) setDialog({ type: 'connection', profile: null }); else if (team?.me.admin) setState({ sharing: { type: 'edit', connection: null } }) }
  useCommands({
    sidebar: () => setHidden(!hidden),
    beside: () => {
      if (dialog) return
      if (right) return setState({ beside: null })
      if (activeTab && tabs.length === 1) newQuery(current ? { connectionId: current.connectionId, database: current.database } : undefined)
      const id = getState().activeTab
      if (id && getState().tabs.length > 1) openBeside(id)
    },
    'own-window': () => { if (activeTab && !dialog) void toOwnWindow(activeTab) },
    'next-tab': () => step(1), 'previous-tab': () => step(-1), 'reopen-tab': () => { if (!dialog) void reopenTab() }, shortcuts: () => setDialog({ type: 'shortcuts' }),
    'new-query': () => newQuery(), 'open-file': () => void openFile(), 'query-files': () => void queryFiles(), 'new-connection': newConnection, 'find-servers': () => setDialog({ type: 'found' }), 'bring-connections': () => setDialog({ type: 'bring' }), 'move-out': () => setDialog({ type: 'move-out' }), 'move-in': () => setDialog({ type: 'move-in' }),
    settings: () => setDialog({ type: 'settings' }), history: () => setDialog({ type: 'history' }), 'saved-queries': () => setDialog({ type: 'saved-queries' }), dashboards: () => setDialog({ type: 'dashboards' }), notebooks: () => setDialog({ type: 'notebooks' }), schedules: () => setDialog({ type: 'schedules' }), plugins: () => setDialog({ type: 'plugins' }), phone: () => setDialog({ type: 'phone' }), 'go-to': () => setDialog({ type: 'go-to' }), 'ai-access': openMcp,
    'ask-ai': () => {
      // A query tab opens the panel on its own.
      if (dialog || current?.type === 'query') return
      newQuery(current ? { connectionId: current.connectionId, database: current.database } : undefined)
      setTimeout(() => sendCommand('ask-ai'), 50)
    },
    'close-tab': () => { if (activeTab && !dialog) void closeTabs([activeTab]) },
  })

  const strip = useRef<HTMLDivElement>(null)
  // The braces matter: Chromium returns a promise here, which React would take for a cleanup function.
  useEffect(() => { void strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [activeTab, tabs.length, ready])

  // The strip gets narrower when a connection is chosen or the window is, and the tab in front stays in sight.
  useEffect(() => {
    if (!strip.current) return
    const watch = new ResizeObserver(() => { void strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) })
    watch.observe(strip.current)
    // A tab also grows when its name changes or it gets the mark of a change.
    const front = strip.current.querySelector('[aria-selected="true"]')
    if (front) watch.observe(front)
    return () => watch.disconnect()
  }, [ready, activeTab])

  /** The names of the pages at the left. A window with one tab of its own has room for that tab only. */
  const rail = onPhone() || (ownWindow && hidden) ? 0 : 76
  const drag = (): void => {
    const move = (e: PointerEvent): void => setSidebar(Math.max(200, Math.min(520, e.clientX - rail)))
    const up = (): void => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  // What was chosen in the sidebar of a phone is under it.
  useEffect(() => { if (onPhone()) setHidden(true) }, [activeTab])
  const profile = profiles.find((p) => p.id === current?.connectionId)
  const info = profile && connected[profile.id]

  if (!ready) return <div className="app" />
  return (
    <div className="app" data-platform={window.bridge.platform} data-hidden={hidden ? '' : undefined} style={{ gridTemplateColumns: onPhone() ? (hidden ? '0 0 minmax(0, 1fr)' : '0 minmax(0, 1fr) 52px') : `${rail}px ${hidden ? (rail ? 0 : 8) : sidebar}px minmax(0, 1fr)` }}>
      {window.bridge.platform === 'darwin' && <div className="titlebar" style={{ width: rail + (hidden ? 0 : sidebar) }} />}
      <nav className="rail" aria-label="Pages" hidden={onPhone() ? hidden : !rail}>
        {inTeam && <RailButton title="Team" icon="team" hint={team?.waiting ? `Team. ${team.waiting === 1 ? 'One change waits' : `${team.waiting} changes wait`} for you` : undefined} current={current?.type === 'team'} waiting={team?.waiting} run={() => openTeam()} />}
        <RailButton title="Saved queries" label="Queries" icon="saved" run={() => setDialog({ type: 'saved-queries' })} />
        <RailButton title="Notebooks" icon="notebooks" current={current?.type === 'notebook'} run={() => setDialog({ type: 'notebooks' })} />
        <RailButton title="Dashboards" icon="dashboards" current={current?.type === 'dashboard'} run={() => setDialog({ type: 'dashboards' })} />
        <RailButton appOnly title="Schedules" icon="schedule" run={() => setDialog({ type: 'schedules' })} />
        <RailButton title="History" icon="history" run={() => setDialog({ type: 'history' })} />
        <span className="grow" />
        {newer && <button className="newer" title={`Storelight ${newer} is out`} onClick={() => void explainUpdate(newer)}>Update</button>}
        <RailButton appOnly title="MCP" icon="mcp" hint={ai?.enabled ? (ai.clients.length ? `Connected: ${ai.clients.join(', ')}` : 'MCP is on') : 'MCP, for Claude and other AI tools'} current={current?.type === 'mcp'} on={ai?.enabled} live={Boolean(ai?.clients.length)} run={openMcp} />
        <RailButton title="Settings" icon="settings" run={() => setDialog({ type: 'settings' })} />
      </nav>
      <Sidebar hidden={hidden} onNew={newConnection} onEdit={(p) => setDialog({ type: 'connection', profile: p })} onCopy={(copied) => setDialog({ type: 'connection', profile: null, copied })} />
      <div className="sidebar-grip" hidden={hidden} style={{ left: rail + sidebar - 6 }} onPointerDown={drag} />
      {onPhone() && !hidden && <button className="scrim" aria-label="Close the sidebar" onClick={() => setHidden(true)} />}
      <main data-env={profile?.environment}>
        <div className="tabs" data-crowded={tabs.length > 5 ? '' : undefined}>
          <button className="icon-button" aria-label={hidden ? 'Show the sidebar' : 'Hide the sidebar'} title={hidden ? 'Show the sidebar' : 'Hide the sidebar'} onClick={() => setHidden(!hidden)}><Icon name="sidebar" /></button>
          {onPhone() && <button className="icon-button" aria-label="Team" data-waiting={team?.waiting || undefined} onClick={() => { setHidden(true); openTeam() }}><Icon name="team" /></button>}
          <div className="tab-list" role="tablist" ref={strip}>
            {tabs.map((t) => {
              const s = status[t.id]
              const p = profiles.find((x) => x.id === t.connectionId)
              return (
                <div key={t.id} className="tab" data-env={p?.environment} role="tab" tabIndex={0} aria-selected={t.id === activeTab} data-shown={right && (t === left || t === right) ? '' : undefined} data-beside={t === right ? '' : undefined} title={p ? `${t.title} on ${p.name}` : t.title}
                  draggable data-dragged={dragged === t.id ? '' : undefined} onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', t.title); setDragged(t.id) }} onDragEnd={(e) => { setDragged(null); if (e.dataTransfer.dropEffect === 'none' && window.bridge.onTabsBack && outside(e)) void toOwnWindow(t.id) }}
                  onDragOver={(e) => { if (dragged) { e.preventDefault(); moveTab(t.id) } }} onDrop={(e) => e.preventDefault()}
                  onContextMenu={(e) => { e.preventDefault(); setTabMenu({ x: e.clientX, y: e.clientY, items: menuOf(t) }) }}
                  onClick={() => setState({ activeTab: t.id })} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) setState({ activeTab: t.id }) }}
                  onAuxClick={(e) => e.button === 1 && void closeTabs([t.id])}>
                  <Icon name={tabIcon(t, objects)} size={15} />
                  <span className="label">{t.title}</span>
                  {s?.running ? <span className="spinner" /> : (s?.edits || s?.transaction) ? <span className="dot" title={s.transaction ? 'Transaction open' : 'Unsaved changes'} /> : null}
                  <button className="icon-button" aria-label={`Close ${t.title}`} onClick={(e) => { e.stopPropagation(); void closeTabs([t.id]) }}><Icon name="close" size={12} /></button>
                </div>
              )
            })}
          </div>
          {tabs.length > 5 && <button className="icon-button" aria-label="List all tabs" title="List all tabs" onClick={(e) => { const { left, bottom } = e.currentTarget.getBoundingClientRect(); setTabMenu({ x: left, y: bottom + 4, items: tabs.map((t) => ({ label: [t.title, profiles.find((x) => x.id === t.connectionId)?.name].filter(Boolean).join(', '), checked: t.id === activeTab, run: () => setState({ activeTab: t.id }) })) }) }}><Icon name="chevron" size={13} className="down" /></button>}
          <button className="icon-button" aria-label="New query" title="New query" onClick={() => newQuery()}><Icon name="plus" /></button>
          <span className="grow" />
          <VeilChip />
          <button className="palette-button" aria-label="Search" title="Search tables, connections and actions" onClick={() => setDialog({ type: 'go-to' })}><Icon name="search" size={14} /><span>Search</span>{shortcutOf('go-to', settings.keys) && <kbd>{keysText('go-to')}</kbd>}</button>
          {profile && (
            <span className="where" data-env={profile.environment} title={`${profile.name}${info ? `, ${`${info.service ?? info.flavor} ${info.version}`.trim()}` : ''}`}>
              {profile.environment === 'production' ? 'Production' : profile.environment === 'staging' ? 'Staging' : ''} <strong>{profile.name}</strong>
              {profile.readOnly && ' read-only'}
              {info && <span className="muted"> {info.service ?? `${info.flavor} ${info.version.split(/[-\s]/)[0]}`.trim()}{info.encrypted || (info.flavor === 'SQLite' && !info.service) || info.flavor === 'DuckDB' ? '' : ', not encrypted'}</span>}
            </span>
          )}
        </div>
        <div className="panes" ref={panes} hidden={!tabs.length} data-two={right ? '' : undefined} style={right ? { '--left': `${share}%` } as CSSProperties : undefined}>
          {tabs.map((t) => {
            const shown = t.id === left?.id || t.id === right?.id
            const active = t.id === activeTab && !dialog
            return (
              <section key={t.id} className="tab-panel" hidden={!shown} data-side={t.id === right?.id ? 'right' : undefined} data-active={t.id === activeTab ? '' : undefined}
                {...(right ? { onPointerDownCapture: () => focusPane(t.id), onFocusCapture: () => focusPane(t.id) } : {})}>
                <Shown value={shown && !dialog}>
                  {t.type === 'query' ? <QueryTab tab={t} active={active} /> : t.type === 'describe' ? <DescribeTab tab={t} /> : t.type === 'team' ? <TeamTab tab={t} active={active} /> : t.type === 'mcp' ? <McpTab status={ai} onChange={setAi} active={active} /> : t.type === 'checkup' ? <CheckupTab tab={t} active={active} /> : t.type === 'migrations' ? <MigrationsTab tab={t} active={active} /> : t.type === 'people' ? <PeopleTab tab={t} active={active} /> : t.type === 'notebook' ? <NotebookTab tab={t} active={active} /> : t.type === 'dashboard' ? <DashboardTab tab={t} active={active} /> : t.type === 'users' ? <UsersTab tab={t} active={active} /> : t.type === 'find' ? <FindTab tab={t} active={active} /> : t.type === 'compare' && t.table !== undefined ? <CompareRowsTab tab={t} table={t.table} active={active} /> : t.type === 'compare' ? <CompareTab tab={t} active={active} /> : t.type === 'activity' ? <ActivityTab tab={t} active={active} /> : t.type === 'live' ? <LiveTab tab={t} /> : t.type === 'debug' ? <DebugTab tab={t} active={active} /> : t.type === 'diagram' ? <DiagramTab tab={t} active={active} /> : <TableTab tab={t} active={active} />}
                </Shown>
              </section>
            )
          })}
          {right && <div className="pane-grip" title="Drag to resize. Double-click for equal halves." onPointerDown={resizePanes} onDoubleClick={() => setShare(50)} />}
          {dragged && tabs.length > 1 && dragged !== right?.id && <div className="drop-side" data-over={overSide ? '' : undefined} onDragOver={(e) => { e.preventDefault(); setOverSide(true) }} onDragLeave={() => setOverSide(false)} onDrop={(e) => { e.preventDefault(); setOverSide(false); setDragged(null); openBeside(dragged) }}><span>Show it on this side</span></div>}
        </div>
        {!tabs.length && <Welcome profiles={profiles} onNew={newConnection} />}
      </main>
      {dialog?.type === 'connection' && <ConnectionDialog existing={dialog.profile} {...(dialog.copied ? { copied: dialog.copied } : {})} onClose={() => setDialog(null)} />}
      {inTeam && <SharingDialogs />}
      {rehearsing && (mustAsk(rehearsing.connection) ? <AskTeamDialog key={rehearsing.sql} {...rehearsing} onClose={() => setState({ rehearsing: null })} /> : <RehearseDialog key={rehearsing.sql} {...rehearsing} onClose={() => setState({ rehearsing: null })} />)}
      {dialog?.type === 'found' && <FoundDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'move-out' && <MoveOutDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'move-in' && <MoveInDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'bring' && <BringDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'settings' && <SettingsDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'history' && <HistoryDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'dashboards' && <DashboardsDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'notebooks' && <NotebooksDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'schedules' && <SchedulesDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'phone' && <PhoneDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'plugins' && <PluginsDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'saved-queries' && <SavedQueriesDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'go-to' && <Palette onClose={() => setDialog(null)} />}
      {dialog?.type === 'shortcuts' && <ShortcutsDialog onClose={() => setDialog(null)} />}
      {tabMenu && <ContextMenu {...tabMenu} close={() => setTabMenu(null)} />}
      <Questions />
      <div className="toasts" aria-live="polite" style={{ left: rail + 12, width: hidden ? 300 : Math.max(240, sidebar - 24) }}>
        {toasts.map((t) => t.action ? (
          <div key={t.id} className="with-action" data-tone={t.tone}><Icon name={t.tone === 'bad' ? 'warning' : 'check'} /><span>{t.text}</span><button onClick={() => { dismissToast(t.id); t.action!.run() }}>{t.action.label}</button></div>
        ) : <button key={t.id} data-tone={t.tone} title="Dismiss" onClick={() => dismissToast(t.id)}>{t.tone !== 'info' && <Icon name={t.tone === 'good' ? 'check' : 'warning'} />}<span>{t.text}</span></button>)}
      </div>
    </div>
  )
}

/** A page of the app, with its name below the picture. */
function RailButton({ title, label, icon, hint, current, waiting, on, live, appOnly, run }: { title: string; /** A shorter name, for the little room there is. */ label?: string; icon: IconName; hint?: string | undefined; current?: boolean; waiting?: number | undefined; on?: boolean | undefined; live?: boolean; appOnly?: boolean; run: () => void }): ReactElement {
  return (
    <button data-app-only={appOnly ? '' : undefined} aria-label={title} title={hint ?? (label ? title : undefined)} aria-current={current ? 'page' : undefined} data-waiting={waiting || undefined} data-on={on ? '' : undefined} data-live={live ? '' : undefined} onClick={run}>
      <Icon name={icon} size={19} /><span>{label ?? title}</span>
    </button>
  )
}

/** Let go beside the window, and not only at its edge. */
const outside = (e: { clientX: number; clientY: number }): boolean => e.clientX < -20 || e.clientY < -20 || e.clientX > innerWidth + 20 || e.clientY > innerHeight + 20

async function explainUpdate(version: string): Promise<void> {
  const command = 'npx storelight@latest'
  const copy = await ask({
    title: `Storelight ${version} is out`, confirm: 'Copy command', width: 460,
    body: <><p>Close Storelight, then run this in a terminal. Your connections and queries stay as they are.</p><code className="block">{command}</code>
      <p>If you installed it from a file, <button type="button" className="link" onClick={() => void attempt(() => api.openPage('downloads'))}>download the new one</button> instead. You can also <button type="button" className="link" onClick={() => void attempt(() => api.openPage('news'))}>see what is new</button>.</p></>,
  })
  if (copy && await attempt(async () => { await api.copy(command); return true })) toast('Copied. Close Storelight and run it in a terminal.', 'good')
}

function tabIcon(tab: Tab, objects: Record<string, DbObject[]>): IconName {
  if (tab.type !== 'table') return tab.type
  const found = objects[objectsKey(tab.connectionId, tab.database, tab.schema)]?.find((o) => o.name === tab.table)
  return found?.kind.includes('view') ? 'view' : 'table'
}

function Welcome({ profiles, onNew }: { profiles: ProfileSummary[]; onNew: () => void }): ReactElement {
  const connected = useApp((s) => s.connected)
  const connecting = useApp((s) => s.connecting)
  const [recent, setRecent] = useState<HistoryEntry[]>([])
  useEffect(() => {
    void api.history('').then((all) => {
      const seen = new Set<string>()
      // What a person wrote and would open again: not notes about imports, and not what an AI tool ran.
      setRecent(all.filter((e) => e.ok && !e.source && !/^(?:--|#)/.test(e.sql) && profiles.some((p) => p.id === e.connectionId) && !seen.has(e.sql) && seen.add(e.sql)).slice(0, 5))
    }, () => {})
  }, [profiles])
  const [making, setMaking] = useState(false)
  const first = !profiles.length
  const open = profiles.filter((p) => connected[p.id])
  const team = useApp((s) => s.team)
  return (
    <div className="welcome">
      <header>
        <h1>{first ? (inTeam ? 'No connections yet' : 'Connect to a database') : open.length === 1 ? `Connected to ${open[0]!.name}` : 'Connections'}</h1>
        <p className="muted">{first ? (inTeam ? (team?.me.admin ? 'Add one, and choose who may do what with it.' : 'An administrator chooses which databases you may use. They show up here by themselves.') : 'Or open a file, or look around with sample data first.') : open.length ? <>Choose a table at the left, or <button className="link" onClick={() => newQuery({ connectionId: open[0]!.id })}>write a query</button>.</> : 'Open one to browse its tables or write a query.'}</p>
      </header>
      {!first && (
        <div className="cards">
          {profiles.map((p) => (
            <button key={p.id} className="card" onClick={() => void connect(p.id).then((ok) => { if (ok) newQuery({ connectionId: p.id }) })}>
              <EngineTile profile={p} size={34} />
              <span className="card-text">
                <strong>{p.name}</strong>
                <span className="muted">{isFile(p.engine) ? (/[\\/]opened-files[\\/]/.test(p.file ?? '') ? 'Kept in Storelight' : p.file) : inTeam ? ({ read: 'You may read', ask: 'You may read, and ask for changes', write: 'You may read and change' }[team?.access[p.id]?.access ?? 'read']) : <>{p.user && `${p.user}@`}{p.host}{p.database ? `/${p.database}` : ''}</>}</span>
              </span>
              {connecting[p.id] ? <span className="spinner" /> : <span className="card-state" data-env={p.environment}>{connected[p.id] ? 'Connected' : p.environment === 'development' ? '' : p.environment}</span>}
            </button>
          ))}
        </div>
      )}
      {inTeam && team?.me.admin && <div className="starts">
        <button data-main={first ? '' : undefined} onClick={onNew}><Icon name="plus" size={18} /><strong>Add a connection</strong><span>Its password stays on the server, and nobody sees it</span></button>
        <button onClick={() => setState({ sharing: { type: 'invite' } })}><Icon name="users" size={18} /><strong>Invite someone</strong><span>You get a link to pass on</span></button>
        <button onClick={() => openTeam('record')}><Icon name="history" size={18} /><strong>See the record</strong><span>Who changed what, with a way back</span></button>
      </div>}
      <div className="starts" data-app-only>
        <button data-main={first ? '' : undefined} onClick={onNew}><Icon name="plus" size={18} /><strong>New connection</strong><span>MySQL, PostgreSQL, SQL Server, Oracle, SQLite, MongoDB, Redis and more</span></button>
        <button onClick={() => sendCommand('find-servers')}><Icon name="search" size={18} /><strong>Find databases</strong><span>Servers that run on this computer or in Docker, ready with one click</span></button>
        <button onClick={() => sendCommand('bring-connections')}><Icon name="download" size={18} /><strong>Bring over connections</strong><span>From DBeaver, TablePlus, DataGrip, MySQL Workbench or pgAdmin</span></button>
        <button onClick={() => void queryFiles()}><Icon name="table" size={18} /><strong>Query a file</strong><span>Use SQL on CSV, Excel and JSON files. The files are only read</span></button>
        <button disabled={making} onClick={() => { setMaking(true); void openSample().finally(() => setMaking(false)) }}>{making ? <span className="spinner" /> : <Icon name="spark" size={18} />}<strong>Try sample data</strong><span>A small made-up shop with 1,500 orders, kept on this computer</span></button>
      </div>
      {recent.length > 0 && (
        <section className="recent">
          <h2>Recent queries</h2>
          {recent.map((e) => (
            <button key={e.id} onClick={() => newQuery({ sql: e.sql, database: e.database, connectionId: e.connectionId })}>
              <code>{e.sql.replace(/\s+/g, ' ').slice(0, 200)}</code><span className="muted">{e.connectionName}</span>
            </button>
          ))}
        </section>
      )}
      <p className="muted tips"><KeysFor command="go-to">finds any table or action</KeysFor> <span className="divider" /> <KeysFor command="shortcuts">lists every shortcut</KeysFor></p>
    </div>
  )
}
