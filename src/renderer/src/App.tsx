import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ProfileSummary, SavedTab } from '../../shared/types'
import { closeTabs, connect, openFile } from './actions'
import { sendCommand, useCommands } from './commands'
import { ConnectionDialog } from './ConnectionDialog'
import { Questions } from './dialogs'
import { Icon } from './icons'
import { GoTo, HistoryDialog, SettingsDialog } from './panels'
import { QueryTab } from './QueryTab'
import { api } from './request'
import { EnvironmentMark, Sidebar } from './Sidebar'
import { attempt, dismissToast, newQuery, setState, useApp, type Tab } from './state'
import { TableTab } from './TableTab'

type Dialog = { type: 'connection'; profile: ProfileSummary | null } | { type: 'settings' | 'history' | 'go-to' } | null

export function App(): ReactElement {
  const [ready, setReady] = useState(false)
  const tabs = useApp((s) => s.tabs)
  const activeTab = useApp((s) => s.activeTab)
  const profiles = useApp((s) => s.profiles)
  const connected = useApp((s) => s.connected)
  const settings = useApp((s) => s.settings)
  const status = useApp((s) => s.status)
  const toasts = useApp((s) => s.toasts)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [sidebar, setSidebar] = useState(268)

  useEffect(() => {
    void attempt(async () => {
      const [list, saved, stored] = await Promise.all([api.listProfiles(), api.getSettings(), api.getTabs()])
      const restored = stored.map((t): Tab => ({ type: 'query', id: t.id, title: t.title, sql: t.sql, connectionId: list.some((p) => p.id === t.connectionId) ? t.connectionId : null, database: '', filePath: t.filePath }))
      setState({ profiles: list, settings: saved, tabs: restored, activeTab: restored[0]?.id ?? null })
    }).finally(() => setReady(true))
  }, [])
  useEffect(() => window.bridge.onMenu(sendCommand), [])

  // Query text is saved as it is typed, so quitting or crashing never loses it.
  const lastSaved = useRef('')
  useEffect(() => {
    if (!ready) return
    const timer = setTimeout(() => {
      const list = tabs.flatMap((t): SavedTab[] => (t.type === 'query' ? [{ id: t.id, title: t.title, sql: t.sql, connectionId: t.connectionId, filePath: t.filePath }] : []))
      const text = JSON.stringify(list)
      if (text === lastSaved.current) return
      lastSaved.current = text
      void attempt(() => api.saveTabs(list))
    }, 500)
    return () => clearTimeout(timer)
  }, [tabs, ready])

  useEffect(() => { document.documentElement.dataset['theme'] = settings.theme }, [settings.theme])

  useCommands({
    'new-query': () => newQuery(), 'open-file': () => void openFile(), 'new-connection': () => setDialog({ type: 'connection', profile: null }),
    settings: () => setDialog({ type: 'settings' }), history: () => setDialog({ type: 'history' }), 'go-to': () => setDialog({ type: 'go-to' }),
    'close-tab': () => { if (activeTab && !dialog) void closeTabs([activeTab]) },
  })

  const drag = (): void => {
    const move = (e: PointerEvent): void => setSidebar(Math.max(200, Math.min(520, e.clientX)))
    const up = (): void => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const current = tabs.find((t) => t.id === activeTab)
  const profile = profiles.find((p) => p.id === current?.connectionId)
  const info = profile && connected[profile.id]

  if (!ready) return <div className="app" />
  return (
    <div className="app" data-platform={window.bridge.platform} style={{ gridTemplateColumns: `${sidebar}px 1fr` }}>
      <div className="titlebar">
        <span className="grow" />
        <button className="icon-button" aria-label="History" title="History" onClick={() => setDialog({ type: 'history' })}><Icon name="history" /></button>
        <button className="icon-button" aria-label="Settings" title="Settings" onClick={() => setDialog({ type: 'settings' })}><Icon name="settings" /></button>
      </div>
      <Sidebar onNew={() => setDialog({ type: 'connection', profile: null })} onEdit={(p) => setDialog({ type: 'connection', profile: p })} />
      <div className="sidebar-grip" style={{ left: sidebar - 3 }} onPointerDown={drag} />
      <main data-env={profile?.environment}>
        <div className="tabs">
          <div className="tab-list" role="tablist">
            {tabs.map((t) => {
              const s = status[t.id]
              const p = profiles.find((x) => x.id === t.connectionId)
              return (
                <div key={t.id} className="tab" role="tab" tabIndex={0} aria-selected={t.id === activeTab} title={p ? `${t.title} on ${p.name}` : t.title}
                  onClick={() => setState({ activeTab: t.id })} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) setState({ activeTab: t.id }) }}
                  onAuxClick={(e) => e.button === 1 && void closeTabs([t.id])}>
                  {p && <EnvironmentMark profile={p} />}
                  <span className="label">{t.title}</span>
                  {s?.running ? <span className="spinner" /> : (s?.edits || s?.transaction) ? <span className="dot" title={s.transaction ? 'Transaction open' : 'Unsaved changes'} /> : null}
                  <button className="icon-button" aria-label={`Close ${t.title}`} onClick={(e) => { e.stopPropagation(); void closeTabs([t.id]) }}><Icon name="close" size={12} /></button>
                </div>
              )
            })}
          </div>
          <button className="icon-button" aria-label="New query" title="New query" onClick={() => newQuery()}><Icon name="plus" /></button>
          <span className="grow" />
          {profile && (
            <span className="where" data-env={profile.environment}>
              {profile.environment === 'production' ? 'Production' : profile.environment === 'staging' ? 'Staging' : ''} <strong>{profile.name}</strong>
              {profile.readOnly && ' read-only'}
              {info && <span className="muted"> {info.flavor} {info.version.split(/[-\s]/)[0]}{info.encrypted ? '' : ', not encrypted'}</span>}
            </span>
          )}
        </div>
        {tabs.map((t) => (
          <section key={t.id} className="tab-panel" hidden={t.id !== activeTab}>
            {t.type === 'query' ? <QueryTab tab={t} active={t.id === activeTab && !dialog} /> : <TableTab tab={t} active={t.id === activeTab && !dialog} />}
          </section>
        ))}
        {!tabs.length && <Welcome profiles={profiles} onNew={() => setDialog({ type: 'connection', profile: null })} />}
      </main>
      {dialog?.type === 'connection' && <ConnectionDialog existing={dialog.profile} onClose={() => setDialog(null)} />}
      {dialog?.type === 'settings' && <SettingsDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'history' && <HistoryDialog onClose={() => setDialog(null)} />}
      {dialog?.type === 'go-to' && <GoTo onClose={() => setDialog(null)} />}
      <Questions />
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => <button key={t.id} data-tone={t.tone} onClick={() => dismissToast(t.id)}>{t.text}</button>)}
      </div>
    </div>
  )
}

function Welcome({ profiles, onNew }: { profiles: ProfileSummary[]; onNew: () => void }): ReactElement {
  const mac = window.bridge.platform === 'darwin'
  const key = (k: string): string => (mac ? `⌘${k}` : `Ctrl+${k}`)
  return (
    <div className="welcome">
      <h1>{profiles.length ? 'Pick a connection' : 'Connect to a database'}</h1>
      <p className="muted">{profiles.length ? 'Open one to browse its tables or write a query.' : 'MySQL, MariaDB and PostgreSQL, directly or through SSH.'}</p>
      <div className="welcome-list">
        {profiles.slice(0, 8).map((p) => (
          <button key={p.id} onClick={() => void connect(p.id).then((ok) => { if (ok) newQuery({ connectionId: p.id }) })}>
            <EnvironmentMark profile={p} /><span>{p.name}</span><span className="muted">{p.user}@{p.host}</span>
          </button>
        ))}
      </div>
      <button className={profiles.length ? '' : 'primary'} onClick={onNew}>New connection</button>
      <dl>
        <dt>{key('T')}</dt><dd>New query</dd>
        <dt>{key('P')}</dt><dd>Go to table</dd>
        <dt>{mac ? '⌘↩' : 'Ctrl+Enter'}</dt><dd>Run the statement at the cursor</dd>
      </dl>
    </div>
  )
}
