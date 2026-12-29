import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { redisWord } from '../../shared/redis'
import { literal } from '../../shared/sql'
import type { DbErrorInfo, LiveMessage } from '../../shared/types'
import { confirmRun, connect, formatCount } from './actions'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { kafkaText, quoteTopic } from '../../shared/kafka'
import { attempt, setState, toast, useApp, type LiveTab as Tab } from './state'

const KEPT = 5000
const SHOWN = 300
interface Heard extends LiveMessage { n: number }

const time = (at: number): string => { const d = new Date(at); return `${d.toLocaleTimeString([], { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}` }
function pretty(text: string): string {
  if (!/^\s*[[{]/.test(text)) return text
  // Numbers that JavaScript would round stay as they came.
  if (/\d{16}/.test(text)) return text
  try { return JSON.stringify(JSON.parse(text), null, 2) } catch { return text }
}

/** Messages of Redis and PostgreSQL, and changes in MongoDB, as they happen. */
export function LiveTab({ tab }: { tab: Tab }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const info = useApp((s) => s.connected[tab.connectionId])
  const engine = profile?.engine ?? 'redis'
  const mongo = engine === 'mongodb'
  const kafka = engine === 'kafka'
  const [names, setNames] = useState(tab.channels ?? (engine === 'postgres' ? '' : '*'))
  const [state, setLive] = useState<'off' | 'starting' | 'on'>('off')
  const [messages, setMessages] = useState<Heard[]>([])
  const [missed, setMissed] = useState(0)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [find, setFind] = useState('')
  const [picked, setPicked] = useState<number | null>(null)
  const [to, setTo] = useState(tab.channels && !tab.channels.includes('*') ? tab.channels : '')
  const [text, setText] = useState('')
  const count = useRef(0)
  const turn = useRef(0)

  useEffect(() => window.bridge.onLive((batch) => {
    if (batch.id !== tab.id) return
    if (batch.ready) setLive('on')
    if (batch.missed) setMissed((m) => m + batch.missed)
    if (batch.messages.length) setMessages((all) => [...batch.messages.map((m) => ({ ...m, n: ++count.current })).reverse(), ...all].slice(0, KEPT))
  }), [tab.id])
  useEffect(() => () => { void api.stopListening(tab.id).catch(() => {}) }, [tab.id])

  const start = async (): Promise<void> => {
    const channels = names.split(',').map((c) => c.trim()).filter(Boolean)
    if (!channels.length) return toast(mongo ? 'Name a collection, or * for all of them.' : kafka ? 'Name a topic first.' : 'Name a channel first.')
    if (mongo && !tab.database) return toast('Choose a database first.')
    if (!(await connect(tab.connectionId))) return
    const mine = ++turn.current
    setError(null)
    setLive('starting')
    try {
      await api.listen(tab.connectionId, tab.id, tab.database, channels)
    } catch (e) {
      if (mine === turn.current) setError(errorInfo(e))
    } finally {
      if (mine === turn.current) setLive('off')
    }
  }
  const stop = (): void => void attempt(() => api.stopListening(tab.id))
  const send = async (): Promise<void> => {
    if (!profile || !to.trim()) return toast(kafka ? 'Name the topic to send to.' : 'Name the channel to send to.')
    const script = kafka ? `INSERT INTO ${quoteTopic(to.trim())} (value) VALUES (${kafkaText(text)})` : engine === 'redis' ? `PUBLISH ${redisWord(to.trim())} ${redisWord(text)}` : `SELECT pg_notify(${literal(to.trim(), 'text', 'postgres')}, ${literal(text, 'text', 'postgres')})`
    if (!(await connect(profile.id)) || !(await confirmRun(script, profile, tab.database))) return
    const report = await attempt(() => api.run(profile.id, { tab: `${tab.id}:send`, database: tab.database, script, maxRows: 10, manualCommit: false }))
    const failed = report?.outcomes.find((o) => o.error)?.error
    if (failed) return toast(failed.message, 'bad')
    if (report) { setText(''); toast(engine === 'redis' ? `Sent. ${Number(report.outcomes[0]?.results[0]?.rows[0]?.[0] ?? 0) === 1 ? '1 program' : `${String(report.outcomes[0]?.results[0]?.rows[0]?.[0] ?? 0)} programs`} heard it` : 'Sent', 'good') }
  }
  const save = async (): Promise<void> => {
    const lines = shown.toReversed().map((m) => JSON.stringify({ time: new Date(m.at).toISOString(), channel: m.channel, message: m.text })).join('\n')
    if (await attempt(() => api.saveText('messages.jsonl', `${lines}\n`))) toast(`Saved ${formatCount(shown.length)} ${shown.length === 1 ? 'message' : 'messages'}`, 'good')
  }

  const needle = find.trim().toLowerCase()
  const shown = useMemo(() => (needle ? messages.filter((m) => m.channel.toLowerCase().includes(needle) || m.text.toLowerCase().includes(needle)) : messages), [messages, needle])
  const current = shown.find((m) => m.n === picked)
  const label = mongo ? 'Collections' : kafka ? 'Topics' : 'Channels'
  const off = state === 'off'
  return (
    <div className="tab-body">
      <form className="toolbar" onSubmit={(e) => { e.preventDefault(); if (off) void start(); else stop() }}>
        {engine !== 'redis' && !kafka && (info?.databases.length ?? 0) > 0 && (
          <select aria-label="Database" value={tab.database} disabled={!off} onChange={(e) => setState((s) => ({ tabs: s.tabs.map((t) => (t.id === tab.id ? { ...t, database: e.target.value } as Tab : t)) }))}>
            {!tab.database && <option value="">Choose a database</option>}
            {info!.databases.map((d) => <option key={d}>{d}</option>)}
          </select>
        )}
        <label className="live-names"><span className="muted">{label}</span><input value={names} disabled={!off} spellCheck={false} placeholder={engine === 'postgres' ? 'orders_changed, jobs' : '*'} onChange={(e) => setNames(e.target.value)} /></label>
        <button className={off ? 'primary' : ''} disabled={state === 'starting'}>{off ? <><Icon name="play" size={13} />Listen</> : <><Icon name="stop" size={13} />Stop</>}</button>
        <span className="muted" role="status">{state === 'on' ? <><i className="live-dot" />Listening</> : state === 'starting' ? 'Connecting' : ''}</span>
        <span className="grow" />
        <div className="search"><Icon name="search" size={14} /><input aria-label="Filter messages" placeholder="Filter messages" value={find} onChange={(e) => setFind(e.target.value)} /></div>
        <button type="button" className="quiet" disabled={!shown.length} onClick={() => void save()}><Icon name="download" />Save</button>
        <button type="button" className="quiet" disabled={!messages.length} onClick={() => { setMessages([]); setMissed(0); setPicked(null) }}>Clear</button>
      </form>
      {error && <ErrorPanel error={error} />}
      <div className="activity">
        {!shown.length ? !error && (
          <div className="empty">
            {needle && messages.length ? <p>Nothing matches.</p> : state === 'on' ? <p>Nothing yet. New {mongo ? 'changes' : 'messages'} appear here as they come in.</p>
              : <p>{mongo ? 'See each change to the documents of a database as it is made. Name collections, or * for all of them.' : kafka ? 'See each message as it arrives. Name topics, separated by commas, or * for all of them. Nothing is marked as read.' : engine === 'redis' ? 'See messages as programs send them with PUBLISH. Names may hold a wildcard, such as orders:*.' : 'See messages as programs send them with NOTIFY. Name the channels, separated by commas.'}</p>}
          </div>
        ) : (
          <table>
            <thead><tr><th>Time</th><th>{mongo ? 'Change' : kafka ? 'Topic' : 'Channel'}</th><th>{mongo ? 'Document' : 'Message'}</th></tr></thead>
            <tbody>
              {shown.slice(0, SHOWN).map((m) => (
                <tr key={m.n} tabIndex={0} aria-selected={m.n === picked} onClick={() => setPicked(m.n)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPicked(m.n) } }}>
                  <td className="mono">{time(m.at)}</td><td>{m.channel}</td><td className="sql mono">{m.text.replace(/\s+/g, ' ').slice(0, 300)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {current && (
        <div className="process">
          <div className="toolbar">
            <strong>{current.channel}</strong><span className="muted">{time(current.at)}</span><span className="grow" />
            <button className="quiet" onClick={() => void navigator.clipboard.writeText(current.text).then(() => toast('Copied', 'good'))}><Icon name="copy" />Copy</button>
            <button className="quiet" aria-label="Close message" onClick={() => setPicked(null)}><Icon name="close" size={13} /></button>
          </div>
          <code className="block live-text">{pretty(current.text) || 'Empty.'}</code>
        </div>
      )}
      <div className="statusbar">
        <span>{formatCount(shown.length)} {mongo ? (shown.length === 1 ? 'change' : 'changes') : shown.length === 1 ? 'message' : 'messages'}{shown.length > SHOWN && `, the newest ${SHOWN} shown`}</span>
        {missed > 0 && <span className="warn">{formatCount(missed)} left out, because too many came at once</span>}
        <span className="grow" />
        {!mongo && !profile?.readOnly && (
          <form className="live-send" onSubmit={(e) => { e.preventDefault(); void send() }}>
            <input aria-label={kafka ? 'Topic to send to' : 'Channel to send to'} placeholder={kafka ? 'Topic' : 'Channel'} value={to} spellCheck={false} onChange={(e) => setTo(e.target.value)} />
            <input aria-label="Message to send" placeholder="Message" value={text} onChange={(e) => setText(e.target.value)} />
            <button>Send</button>
          </form>
        )}
      </div>
    </div>
  )
}
