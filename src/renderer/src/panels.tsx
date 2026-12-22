import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { HistoryEntry, Settings } from '../../shared/types'
import { formatCount, formatDuration } from './actions'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { api } from './request'
import { attempt, getState, newQuery, openTable, profileOf, setState, useApp } from './state'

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
        <button disabled={!entries.length} onClick={() => void ask({ title: 'Clear history?', body: <p>Every statement in the history is removed.</p>, confirm: 'Clear', danger: true }).then(async (yes) => { if (yes) { await attempt(() => api.clearHistory()); load() } })}>Clear history</button>
        <span className="grow" /><span className="muted">Kept only on this computer. Passwords in statements are hidden.</span>
      </>
    }>
      <div className="search"><Icon name="search" size={14} /><input autoFocus aria-label="Search history" placeholder="Search statements" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
      <div className="history-list">
        {!entries.length && <p className="empty">{search ? 'No statement matches.' : 'Statements you run appear here.'}</p>}
        {entries.map((e) => (
          <button key={e.id} onClick={() => open(e)}>
            <code>{e.sql.replace(/\s+/g, ' ').slice(0, 240)}</code>
            <span className="muted">{new Date(e.at).toLocaleString()} on {e.connectionName}{e.database ? `, ${e.database}` : ''}. {e.ok ? `${formatCount(e.rows ?? 0)} rows, ${formatDuration(e.durationMs)}` : <span className="bad">{e.error}</span>}</span>
          </button>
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
    }
  }
  return (
    <Modal title="Settings" width={420} onClose={onClose} footer={<><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => void save()}>Save</button></>}>
      <label className="field"><span>Appearance</span>
        <select value={draft.theme} onChange={(e) => setDraft({ ...draft, theme: e.target.value as Settings['theme'] })}>
          <option value="system">Match the system</option><option value="light">Light</option><option value="dark">Dark</option>
        </select>
      </label>
      {number('Most rows a query shows', 'maxRows', 1, 100_000)}
      {number('Rows on each table page', 'pageSize', 10, 5000)}
      {number('Text size in the editor and grid', 'fontSize', 10, 24)}
    </Modal>
  )
}

export function GoTo({ onClose }: { onClose: () => void }): ReactElement {
  const objects = useApp((s) => s.objects)
  const [search, setSearch] = useState('')
  const [index, setIndex] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const all = useMemo(() => Object.entries(objects).flatMap(([key, items]) => {
    const [id, database, schema] = JSON.parse(key) as [string, string, string]
    return items.filter((o) => o.kind !== 'procedure' && o.kind !== 'function').map((o) => ({ id, database, schema, name: o.name, kind: o.kind }))
  }), [objects])
  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const score = (name: string): number => {
      const n = name.toLowerCase()
      return n === needle ? 0 : n.startsWith(needle) ? 1 : n.includes(needle) ? 2 : 3
    }
    return all.map((o) => ({ ...o, score: score(o.name) })).filter((o) => o.score < 3).sort((a, b) => a.score - b.score || a.name.length - b.name.length || a.name.localeCompare(b.name)).slice(0, 50)
  }, [all, search])
  useEffect(() => setIndex(0), [search])
  useEffect(() => list.current?.children[index]?.scrollIntoView({ block: 'nearest' }), [index])
  const open = (i: number): void => {
    const m = matches[i]
    if (!m) return
    openTable(m.id, m.database, m.schema, m.name)
    onClose()
  }
  return (
    <Modal title="Go to table" width={520} onClose={onClose}>
      <input autoFocus aria-label="Table name" placeholder="Table name" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); setIndex(Math.min(index + 1, matches.length - 1)) }
        if (e.key === 'ArrowUp') { e.preventDefault(); setIndex(Math.max(index - 1, 0)) }
        if (e.key === 'Enter') open(index)
      }} />
      <div className="goto-list" ref={list}>
        {matches.map((m, i) => (
          <button key={`${m.id}/${m.database}/${m.schema}/${m.name}`} data-current={i === index ? '' : undefined} onClick={() => open(i)}>
            <Icon name={m.kind === 'table' ? 'table' : 'view'} size={14} /><span>{m.name}</span><span className="muted">{m.schema}, {getState().profiles.find((p) => p.id === m.id)?.name}</span>
          </button>
        ))}
        {!matches.length && <p className="empty">{all.length ? 'No table matches.' : 'Connect to a database first. Tables from databases you have opened appear here.'}</p>}
      </div>
    </Modal>
  )
}
