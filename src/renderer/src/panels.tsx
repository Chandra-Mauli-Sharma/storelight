import { Fragment, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { loadSnippets } from './snippets'
import type { Dashboard } from '../../shared/dashboard'
import type { Notebook } from '../../shared/notebook'
import { isRelation } from '../../shared/routines'
import { canListen, chargesByQuery, COLORS, hasLinks, isFile, isStateless, isRelational, LANGUAGES, type HistoryEntry, type SavedQuery, type Settings } from '../../shared/types'
import { connect, formatCount, formatDuration } from './actions'
import { setVeil } from './veil'
import type { MenuCommand } from '../../shared/api'
import { sendCommand } from './commands'
import { keepLanguage } from './words'
import { ask, Modal, Nothing } from './dialogs'
import { Icon, type IconName } from './icons'
import { api } from './request'
import { Keys, type Shortcut, shortcutOf } from './shortcuts'
import { Sql } from './Sql'
import { inTeam, APP_ONLY, openTeam } from './team'
import { missingName } from '../../shared/sharing'
import { SharedFooter, ShareButton } from './Sharing'
import { attempt, newQuery, openActivity, openLive, openCheckup, openMigrations, openPeople, openDescribe, openDashboard, openNotebook, openDiagram, openTable, openUsers, getState, profileOf, setState, useApp, toast } from './state'

const dayOf = (at: number): string => {
  const date = new Date(at).toDateString()
  if (date === new Date().toDateString()) return 'Today'
  if (date === new Date(Date.now() - 86_400_000).toDateString()) return 'Yesterday'
  return new Date(at).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
}

export function HistoryDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [search, setSearch] = useState('')
  const [entries, setEntries] = useState<HistoryEntry[]>([])
  const load = (): void => void attempt(() => api.history(search)).then((e) => e && setEntries(e))
  useEffect(load, [search])
  const open = (e: HistoryEntry): void => {
    newQuery({ sql: e.sql, database: e.database, connectionId: profileOf(e.connectionId) ? e.connectionId : null })
    onClose()
  }
  return (
    <Modal title="History" width={760} onClose={onClose} footer={
      <>
        <button data-app-only disabled={!entries.length} onClick={() => void ask({ title: 'Clear history?', body: <p>Every statement in the history is removed.</p>, confirm: 'Clear', danger: true }).then(async (yes) => { if (yes) { await attempt(() => api.clearHistory()); load() } })}>Clear history</button>
        <span className="grow" /><span className="muted">{inTeam ? 'What you ran. The team sees it in the record. Passwords in statements are hidden.' : 'Kept only on this computer. Passwords in statements are hidden.'}</span>
      </>
    }>
      <div className="search"><Icon name="search" size={14} /><input autoFocus aria-label="Search history" placeholder="Search statements" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
      <div className="history-list">
        {!entries.length && <Nothing icon="history"><p>{search ? 'No statement matches.' : 'Statements you run appear here.'}</p></Nothing>}
        {entries.map((e, i) => {
          const day = dayOf(e.at)
          return <Fragment key={e.id}>{(i === 0 || day !== dayOf(entries[i - 1]!.at)) && <h3>{day}</h3>}
          <button onClick={() => open(e)}>
            <code>{e.sql.replace(/\s+/g, ' ').slice(0, 240)}</code>
            <span className="muted">{e.source && <span className="badge">{e.source}</span>}{new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} on {e.connectionName}{e.database ? `, ${e.database}` : ''}. {e.ok ? `${e.rows === null ? '' : `${formatCount(e.rows)} ${e.rows === 1 ? 'row' : 'rows'}, `}${formatDuration(e.durationMs)}` : <span className="bad">{e.error}</span>}</span>
          </button></Fragment>
        })}
      </div>
    </Modal>
  )
}

export function openSaved(q: SavedQuery): void {
  newQuery({ title: q.name, sql: q.sql, database: q.database, connectionId: profileOf(q.connectionId) ? q.connectionId : null, savedId: q.id, savedText: q.sql })
}

export function SavedQueriesDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [search, setSearch] = useState('')
  const [all, setAll] = useState<SavedQuery[]>([])
  const load = (): void => void attempt(() => api.savedQueries()).then((q) => q && setAll(q))
  useEffect(load, [])
  const needle = search.trim().toLowerCase()
  const profiles = useApp((s) => s.profiles)
  const here = useApp((s) => s.tabs.find((t) => t.id === s.activeTab)?.connectionId ?? null)
  const place = (q: SavedQuery): string => profiles.find((p) => p.id === q.connectionId)?.name ?? (missingName(q.connectionId) ? `${missingName(q.connectionId)} (not on this computer)` : 'Any connection')
  const matches = all.filter((q) => [q.name, q.short ?? '', q.sql, place(q)].some((text) => text.toLowerCase().includes(needle)))
  // The queries of the connection that is in front come first.
  const shown = matches.toSorted((a, b) => Number(b.connectionId === here) - Number(a.connectionId === here) || place(a).localeCompare(place(b)) || a.name.localeCompare(b.name))
  const rename = async (q: SavedQuery): Promise<void> => {
    const answer = await ask({ title: `Rename ${q.name}`, confirm: 'Rename', input: { label: 'Name', value: q.name }, body: <></> })
    const name = answer?.text.trim()
    if (!name || name === q.name) return
    if (all.some((x) => x.id !== q.id && x.name === name)) return toast('Another query has this name.', 'bad')
    await attempt(() => api.saveQuery({ ...q, name }))
    load()
  }
  const shorten = async (q: SavedQuery): Promise<void> => {
    const answer = await ask({
      title: `Short name for ${q.name}`, confirm: 'Save', input: { label: 'Short name', value: q.short ?? '' },
      body: <p className="muted">Type it in any editor to put the query there. Write <code>{'${name}'}</code> in the query for a part to fill in, and go to the next one with Tab.</p>,
    })
    if (!answer || answer.text.trim() === (q.short ?? '')) return
    await attempt(async () => { await api.saveQuery({ ...q, short: answer.text.trim() }); await loadSnippets() })
    load()
  }
  const remove = async (q: SavedQuery): Promise<void> => {
    if (!(await ask({ title: `Remove ${q.name}?`, body: <p>{q.shared ? 'Its file in the shared folder is removed. ' : ''}Tabs that are open keep their text.</p>, confirm: 'Remove', danger: true }))) return
    await attempt(async () => { await api.removeQuery(q.id); await loadSnippets() })
    load()
  }
  return (
    <Modal title="Saved queries" width={720} onClose={onClose} footer={<><SharedFooter changed={load} /><span className="grow" /></>}>
      <div className="search"><Icon name="search" size={14} /><input autoFocus aria-label="Search saved queries" placeholder="Search names and SQL" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
      <div className="saved-list">
        {!shown.length && <Nothing icon="saved" action={!all.length && <button className="primary" onClick={() => { onClose(); newQuery() }}><Icon name="plus" />New query</button>}><p>{all.length ? 'No saved query matches.' : 'Choose Save query in a query tab to keep it here.'}</p></Nothing>}
        {shown.map((q, i) => (<Fragment key={q.id}>
          {(i === 0 || place(q) !== place(shown[i - 1]!)) && <h3>{place(q)}</h3>}
          <div>
            <button onClick={() => { openSaved(q); onClose() }}>
              <strong>{q.name}{q.short && <code className="short">{q.short}</code>}</strong>
              <Sql engine={profiles.find((p) => p.id === q.connectionId)?.engine} text={q.sql.replace(/\s+/g, ' ').slice(0, 200)} className="plain" />
            </button>
            <ShareButton kind="queries" item={q} changed={load} />
            <button className="icon-button" aria-label={`Short name for ${q.name}`} title="Short name" onClick={() => void shorten(q)}><Icon name="snippet" /></button>
            <button className="icon-button" aria-label={`Rename ${q.name}`} title="Rename" onClick={() => void rename(q)}><Icon name="edit" /></button>
            <button className="icon-button" aria-label={`Remove ${q.name}`} title="Remove" onClick={() => void remove(q)}><Icon name="trash" /></button>
          </div></Fragment>
        ))}
      </div>
    </Modal>
  )
}

export function SettingsDialog({ onClose }: { onClose: () => void }): ReactElement {
  const settings = useApp((s) => s.settings)
  const [draft, setDraft] = useState<Settings>(settings)
  const number = (label: string, key: 'maxRows' | 'pageSize' | 'fontSize', min: number, max: number): ReactElement => (
    <label className="field"><span>{label}</span><input type="number" min={min} max={max} value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.valueAsNumber || 0 })} /></label>
  )
  const save = async (): Promise<void> => {
    if (await attempt(async () => { await api.saveSettings(draft); return true })) {
      setState({ settings: draft })
      onClose()
      if (!keepLanguage(draft.language)) return
      const busy = Object.values(getState().status).some((s) => s.running || s.edits || s.transaction)
      if (busy) toast('The language changes when this page opens again.', 'info', { label: 'Open again', run: () => location.reload() })
      else location.reload()
    }
  }
  return (
    <Modal title="Settings" width={620} onClose={onClose} footer={<><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => void save()}>Save</button></>}>
      <div className="settings">
        <section>
          <h3>How it looks</h3>
          <label className="field"><span>Language</span>
            <select data-first value={draft.language} onChange={(e) => setDraft({ ...draft, language: e.target.value as Settings['language'] })}>
              {Object.entries(LANGUAGES).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <label className="field"><span>Appearance</span>
            <select value={draft.theme} onChange={(e) => setDraft({ ...draft, theme: e.target.value as Settings['theme'] })}>
              <option value="system">Match the system</option><option value="light">Light</option><option value="dark">Dark</option>
            </select>
          </label>
          <div className="field"><span>Color</span>
            <div className="colors" role="radiogroup" aria-label="Color">
              {Object.entries(COLORS).map(([id, name]) => <button key={id} type="button" role="radio" aria-checked={draft.color === id} aria-label={name} title={name} data-color={id} onClick={() => setDraft({ ...draft, color: id as Settings['color'] })} />)}
            </div>
          </div>
          {number('Text size in the editor and grid', 'fontSize', 10, 24)}
        </section>
        <section>
          <h3>Rows shown</h3>
          {number('Most rows a query shows', 'maxRows', 1, 100_000)}
          {number('Rows on each table page', 'pageSize', 10, 5000)}
          <label className="check"><input type="checkbox" checked={draft.compactRows} onChange={(e) => setDraft({ ...draft, compactRows: e.target.checked })} />Lower rows, to fit more on the screen</label>
        </section>
        <section>
          <h3>Query editor</h3>
          <label className="check"><input type="checkbox" checked={draft.checkNames} onChange={(e) => setDraft({ ...draft, checkNames: e.target.checked })} />Mark likely mistakes in a query, and names that the database does not have</label>
          <label className="check"><input type="checkbox" checked={draft.wrapLines} onChange={(e) => setDraft({ ...draft, wrapLines: e.target.checked })} />Wrap long lines in the editor</label>
          <label className="check"><input type="checkbox" checked={draft.vim} onChange={(e) => setDraft({ ...draft, vim: e.target.checked })} />Use the keys of Vim in the editor</label>
        </section>
        <section>
          <h3>Safety</h3>
          <label className="check"><input type="checkbox" checked={draft.keepUndo} onChange={(e) => setDraft({ ...draft, keepUndo: e.target.checked })} />Offer to undo an INSERT, UPDATE or DELETE of up to 1,000 rows</label>
          <label className="check"><input type="checkbox" checked={draft.veil} onChange={(e) => setDraft({ ...draft, veil: e.target.checked })} />Hide personal data, such as names, email addresses and phone numbers</label>
        </section>
        <section data-app-only>
          <h3>This app</h3>
          <label data-app-only className="check"><input type="checkbox" checked={draft.keepRunning} onChange={(e) => setDraft({ ...draft, keepRunning: e.target.checked })} />Keep running in the {window.bridge.platform === 'darwin' ? 'menu bar' : 'tray'} when the window is closed, for schedules and AI tools</label>
          <label data-app-only className="check"><input type="checkbox" checked={draft.checkUpdates} onChange={(e) => setDraft({ ...draft, checkUpdates: e.target.checked })} />Tell me when a new version is out</label>
        </section>
      </div>
    </Modal>
  )
}

interface PaletteItem {
  key: string
  name: string
  note: string
  icon: IconName
  keys?: Shortcut | undefined
  run: () => void
}

/** A tab does not listen while a dialog is open, so it gets the command once this one has closed. */
const toTab = (command: MenuCommand): void => void setTimeout(() => sendCommand(command), 50)

/** Finds tables, saved connections and actions by name. */
export function Palette({ onClose }: { onClose: () => void }): ReactElement {
  const objects = useApp((s) => s.objects)
  const profiles = useApp((s) => s.profiles)
  const veil = useApp((s) => s.settings.veil)
  const [search, setSearch] = useState('')
  const [index, setIndex] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const [saved, setSaved] = useState<SavedQuery[]>([])
  useEffect(() => void attempt(() => api.savedQueries()).then((q) => q && setSaved(q)), [])
  const [boards, setBoards] = useState<Dashboard[]>([])
  useEffect(() => void attempt(() => api.dashboards()).then((d) => d && setBoards(d)), [])
  const [books, setBooks] = useState<Notebook[]>([])
  useEffect(() => void attempt(() => api.notebooks()).then((n) => n && setBooks(n)), [])
  const items = useMemo<PaletteItem[]>(() => ([
    ...Object.entries(objects).flatMap(([key, found]) => {
      const [id, database, schema] = JSON.parse(key) as [string, string, string]
      return found.filter((o) => isRelation(o.kind)).map((o): PaletteItem => ({
        key: `${key}/${o.name}`, name: profileOf(id)?.engine === 'redis' && o.name === '*' ? 'All keys' : o.name, note: `${schema}, ${profileOf(id)?.name ?? ''}`, icon: o.kind === 'table' ? 'table' : 'view', run: () => openTable(id, database, schema, o.name),
      }))
    }),
    ...Object.keys(objects).filter((key) => hasLinks(profileOf((JSON.parse(key) as [string])[0])?.engine)).map((key): PaletteItem => {
      const [id, database, schema] = JSON.parse(key) as [string, string, string]
      return { key: `${key}/diagram`, name: `${schema} diagram`, note: profileOf(id)?.name ?? '', icon: 'diagram', run: () => openDiagram(id, database, schema) }
    }),
    ...Object.keys(objects).filter((key) => isRelational(profileOf((JSON.parse(key) as [string])[0])?.engine)).map((key): PaletteItem => {
      const [id, database, schema] = JSON.parse(key) as [string, string, string]
      return { key: `${key}/checkup`, name: `${schema} check-up`, note: profileOf(id)?.name ?? '', icon: 'checkup', run: () => openCheckup(id, database, schema) }
    }),
    ...Object.keys(objects).filter((key) => isRelational(profileOf((JSON.parse(key) as [string])[0])?.engine)).map((key): PaletteItem => {
      const [id, database, schema] = JSON.parse(key) as [string, string, string]
      return { key: `${key}/people`, name: `${schema} personal data`, note: profileOf(id)?.name ?? '', icon: 'people', run: () => openPeople(id, database, schema) }
    }),
    ...Object.keys(objects).filter((key) => isRelational(profileOf((JSON.parse(key) as [string])[0])?.engine)).map((key): PaletteItem => {
      const [id, database, schema] = JSON.parse(key) as [string, string, string]
      return { key: `${key}/migrations`, name: `${schema} migrations`, note: profileOf(id)?.name ?? '', icon: 'migrations', run: () => openMigrations(id, database, schema) }
    }),
    ...Object.keys(objects).filter((key) => profileOf((JSON.parse(key) as [string])[0])?.engine !== 'redis').map((key): PaletteItem => {
      const [id, database, schema] = JSON.parse(key) as [string, string, string]
      return { key: `${key}/describe`, name: `${schema} descriptions`, note: profileOf(id)?.name ?? '', icon: 'describe', run: () => openDescribe(id, database, schema) }
    }),
    ...profiles.filter((p) => !isFile(p.engine) && !isStateless(p.engine)).map((p): PaletteItem => ({ key: `${p.id}/why`, name: `Why is ${p.name} slow right now?`, note: 'Locks, busy queries and missing indexes', icon: 'activity', run: () => void connect(p.id).then((ok) => { if (ok) openActivity(p.id, 'why') }) })),
    ...profiles.filter((p) => chargesByQuery(p.engine)).map((p): PaletteItem => ({ key: `${p.id}/cost`, name: `What ${p.name} cost`, note: 'By day, person and query, for the last 30 days', icon: 'activity', run: () => void connect(p.id).then((ok) => { if (ok) openActivity(p.id, 'cost') }) })),
    ...profiles.filter((p) => !isFile(p.engine)).map((p): PaletteItem => ({ key: `${p.id}/activity`, name: `${p.name} activity`, note: 'What the server is running', icon: 'activity', run: () => void connect(p.id).then((ok) => { if (ok) openActivity(p.id) }) })),
    ...profiles.filter((p) => canListen(p.engine)).map((p): PaletteItem => ({ key: `${p.id}/live`, name: `${p.name} live`, note: p.engine === 'mongodb' ? 'Changes as they happen' : 'Messages as they come in', icon: 'live', run: () => void connect(p.id).then((ok) => { if (ok) openLive(p.id) }) })),
    ...profiles.filter((p) => !isFile(p.engine) && isRelational(p.engine) && p.engine !== 'oracle').map((p): PaletteItem => ({ key: `${p.id}/users`, name: `${p.name} users`, note: 'Users and rights', icon: 'users', run: () => void connect(p.id).then((ok) => { if (ok) openUsers(p.id) }) })),
    ...boards.map((d): PaletteItem => ({ key: d.id, name: d.name, note: 'Dashboard', icon: 'dashboard', run: () => openDashboard(d) })),
    ...books.map((n): PaletteItem => ({ key: n.id, name: n.name, note: 'Notebook', icon: 'notebook', run: () => openNotebook(n) })),
    ...saved.map((q): PaletteItem => ({ key: q.id, name: q.name, note: 'Saved query', icon: 'saved', run: () => openSaved(q) })),
    ...profiles.map((p): PaletteItem => ({ key: p.id, name: p.name, note: 'New query', icon: 'database', run: () => void connect(p.id).then((ok) => { if (ok) newQuery({ connectionId: p.id }) }) })),
    ...([['new-query', 'New query', 'plus'], ['new-connection', 'New connection', 'plus'], ['find-servers', 'Find databases on this computer', 'search'], ['bring-connections', 'Bring over connections from another program', 'download'], ['move-out', 'Take everything to another computer', 'share'], ['move-in', 'Bring in from another computer', 'download'], ['open-file', 'Open SQL file', 'code'], ['query-files', 'Query data files', 'table'], ['schedules', 'Schedules', 'schedule'], ['saved-queries', 'Saved queries', 'saved'], ['dashboards', 'Dashboards', 'dashboards'], ['notebooks', 'Notebooks', 'notebooks'], ['plugins', 'Plugins', 'plugin'], ['phone', 'Use it on your phone', 'phone'], ['history', 'History', 'history'], ['ai-access', 'MCP: connect Claude, Cursor and other AI tools', 'mcp'], ['sidebar', 'Show or hide the sidebar', 'panel'], ['beside', 'Two tabs side by side, or one', 'panel'], ['reopen-tab', 'Reopen closed tab', 'history'], ['shortcuts', 'Keyboard shortcuts', 'key'], ['settings', 'Settings', 'settings']] as const)
      .map(([command, name, icon]): PaletteItem => ({ key: command, name, note: 'Action', icon, keys: shortcutOf(command), run: () => sendCommand(command) })),
    ...(getState().tabs.find((t) => t.id === getState().activeTab)?.type === 'query' ? [{ key: 'translate', name: 'Translate the query to another database', note: 'Action', icon: 'code', run: () => toTab('translate') } as PaletteItem, { key: 'race', name: 'Speed test of two queries', note: 'Action', icon: 'activity', run: () => toTab('race') } as PaletteItem] : []),
    ...(getState().tabs.length && window.bridge.onTabsBack ? [{ key: 'own-window', name: 'Move the tab to a new window', note: 'Action', icon: 'open', keys: shortcutOf('own-window'), run: () => sendCommand('own-window') } as PaletteItem] : []),
    { key: 'veil', name: veil ? 'Show personal data' : 'Hide personal data', note: 'Action', icon: 'hidden', run: () => void setVeil(!veil) },
    ...(inTeam ? [{ key: 'team', name: 'Team', note: 'Action', icon: 'team', run: () => openTeam() } as PaletteItem] : []),
  ] as PaletteItem[]).filter((i) => !inTeam || !(APP_ONLY.has(i.key) || /\/(?:people|migrations|describe|activity|live|users|why)$/.test(i.key))), [objects, profiles, saved, boards, books, veil])
  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase()
    if (!needle) return [...items.filter((i) => i.note === 'Action'), ...items.filter((i) => i.note !== 'Action')].slice(0, 60)
    const score = (name: string): number => {
      const n = name.toLowerCase()
      return n === needle ? 0 : n.startsWith(needle) ? 1 : n.includes(needle) ? 2 : 3
    }
    return items.map((o) => ({ ...o, score: score(o.name) })).filter((o) => o.score < 3).sort((a, b) => a.score - b.score || a.name.length - b.name.length || a.name.localeCompare(b.name)).slice(0, 60)
  }, [items, search])
  useEffect(() => setIndex(0), [search])
  // The braces matter: Chromium returns a promise here, which React would take for a cleanup function.
  useEffect(() => { void list.current?.children[index]?.scrollIntoView({ block: 'nearest' }) }, [index])
  const open = (i: number): void => {
    const match = matches[i]
    if (!match) return
    onClose()
    match.run()
  }
  return (
    <Modal title="Search" bare width={580} onClose={onClose}>
      <div className="palette-input">
        <Icon name="search" />
        <input autoFocus aria-label="Search tables and actions" placeholder="Search tables, connections and actions" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setIndex(Math.min(index + 1, matches.length - 1)) }
          if (e.key === 'ArrowUp') { e.preventDefault(); setIndex(Math.max(index - 1, 0)) }
          if (e.key === 'Enter') { e.preventDefault(); open(index) }
        }} />
      </div>
      <div className="palette-list" ref={list}>
        {matches.map((m, i) => (
          <button key={m.key} data-current={i === index ? '' : undefined} onPointerMove={() => setIndex(i)} onClick={() => open(i)}>
            <Icon name={m.icon} size={15} /><span>{m.name}</span>{m.keys ? <Keys keys={m.keys} /> : <span className="muted">{m.note}</span>}
          </button>
        ))}
        {!matches.length && <p className="empty">Nothing matches. Tables appear here once you have opened their database.</p>}
      </div>
    </Modal>
  )
}
