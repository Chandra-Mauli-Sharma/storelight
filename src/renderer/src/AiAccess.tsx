import { useEffect, useState, type ReactElement } from 'react'
import type { AiAccess, AiClient, AiClientId, AiSettings, AiStatus, ApprovalRequest, Hidden, HistoryEntry, ProfileSummary } from '../../shared/types'
import { hidesAnything, NOTHING_HIDDEN, readNames } from '../../shared/privacy'
import { Affects } from './Affects'
import { ask, Modal } from './dialogs'
import { Icon, type IconName } from './icons'
import { api } from './request'
import { EngineTile } from './Sidebar'
import { attempt, newQuery, toast, useApp } from './state'

/** Asks the person to allow a change that an AI tool wants to make. */
export function askApproval(request: ApprovalRequest): void {
  const ended = new AbortController()
  const stop = window.bridge.onApprovalEnded((id) => { if (id === request.id) ended.abort() })
  const production = request.environment === 'production'
  void ask({
    title: `${request.client} wants to change ${request.connectionName}`, confirm: 'Allow once', dismiss: 'Decline', width: 620, danger: true, signal: ended.signal,
    ...(production ? { typeToConfirm: request.connectionName } : {}),
    body: (
      <>
        {production && <p className="risk">{request.connectionName} is marked as production.</p>}
        <p>Its reason: “{request.reason}”</p>
        <code className="block tall">{request.sql}</code>
        {request.affects && <Affects affected={request.affects} />}
        {request.dangers.map((d) => <p key={d} className="risk">{d}</p>)}
        <p className="muted">{request.database ? `Runs in ${request.database}. ` : ''}Check the SQL itself, because the reason is written by the AI tool.</p>
      </>
    ),
  }).then((answer) => {
    stop()
    if (!ended.signal.aborted) void api.answerApproval(request.id, answer !== null).catch(() => {})
  })
}

const quote = (part: string): string => (/^[\w./-]+$/.test(part) ? part : `"${part.replace(/(["\\$`])/g, '\\$1')}"`)

const CLIENTS: Record<AiClientId, string> = { 'claude-desktop': 'Claude Desktop', cursor: 'Cursor' }
const COMMANDS = {
  'claude-code': { name: 'Claude Code', add: 'claude mcp add --transport stdio --scope user storelight --' },
  codex: { name: 'Codex', add: 'codex mcp add storelight --' },
} as const

const ABILITIES: { icon: IconName; title: string; text: string }[] = [
  { icon: 'diagram', title: 'Learn your database', text: 'See all tables and how they are linked, and what a column holds.' },
  { icon: 'code', title: 'Answer questions', text: 'Write and run queries that only read, for up to 30 seconds each.' },
  { icon: 'search', title: 'Find a value', text: 'Look for an email address or an order number in every table.' },
  { icon: 'checkup', title: 'Check up and speed up', text: 'Find missing keys and unused indexes, and read the plan of a slow query.' },
  { icon: 'dashboards', title: 'Build a dashboard', text: 'Make numbers and charts that open here, in Storelight.' },
  { icon: 'saved', title: 'Use your saved queries', text: 'Read the ones of shared connections, to count things the way you do.' },
]
/** The first words of a prompt that a person can paste into their AI tool. */
const EXAMPLES = ['What is in my {name} database, and what can it answer?', 'Build a dashboard of the most important numbers in {name}.', 'Check up {name} and tell me what to fix first.']

/** Everything about MCP in one place: which AI tools may come in, what they see, and what they did. */
export function McpTab({ status, onChange, active }: { status: AiStatus | null; onChange: (s: AiStatus) => void; active: boolean }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const [clients, setClients] = useState<AiClient[]>([])
  const [recent, setRecent] = useState<HistoryEntry[]>([])
  const [busy, setBusy] = useState(false)
  const on = status?.enabled === true

  useEffect(() => {
    if (!active) return
    // The settings of an AI tool can be changed in that tool as well.
    const look = (): void => {
      void api.aiHistory().then(setRecent, () => {})
      void api.aiClients().then(setClients, () => {})
    }
    look()
    const timer = setInterval(look, 3000)
    return () => clearInterval(timer)
  }, [active, on])

  const save = async (change: Partial<AiSettings>): Promise<void> => {
    if (!status) return
    // Shown at once, then corrected by what was really saved.
    onChange({ ...status, ...change })
    const next = await attempt(() => api.saveAi({ enabled: status.enabled, access: status.access, hidden: status.hidden ?? {}, ...change }))
    onChange(next ?? status)
  }
  const setAccess = (id: string, value: AiAccess | 'none'): void => {
    const { [id]: _old, ...rest } = status!.access
    void save({ access: value === 'none' ? rest : { ...rest, [id]: value } })
  }
  const [hiding, setHiding] = useState<ProfileSummary | null>(null)
  const hiddenOn = (id: string): Hidden => status!.hidden?.[id] ?? NOTHING_HIDDEN
  const change = async (client: AiClient, add: boolean): Promise<void> => {
    setBusy(true)
    const next = await attempt(() => api.changeAiClient(client.id, add))
    setBusy(false)
    if (!next) return
    setClients(next)
    toast(add ? `Added to ${CLIENTS[client.id]}. Quit it and open it again.` : `Taken out of ${CLIENTS[client.id]}`, 'good')
  }
  const copy = (text: string): void => { void api.copy(text); toast('Copied') }
  if (!status) return <p className="empty">Loading</p>

  const line = [status.command, ...status.args].map(quote).join(' ')
  const json = JSON.stringify({ mcpServers: { storelight: { command: status.command, args: status.args } } }, null, 2)
  const shared = profiles.filter((p) => status.access[p.id])
  return (
    <div className="tab-body checkup mcp">
      <div className="toolbar">
        <h2>MCP</h2>
        {on && <span className="muted" role="status">{status.clients.length ? <span className="live">{status.clients.join(', ')} connected</span> : 'On, waiting for an AI tool'}</span>}
        <span className="grow" />
        <label className="mcp-switch"><span>Let AI tools use Storelight</span><input type="checkbox" role="switch" checked={status.enabled} onChange={(e) => void save({ enabled: e.target.checked })} /></label>
      </div>
      <div className="checkup-page">
        <p className="mcp-intro">Ask about your data in Claude, Cursor or another AI tool. It works through Storelight, while this app is open. It sees only the connections you share, never your passwords, and it can change data only after you approve the exact statement here.</p>
        {status.error && <p className="outcome" role="alert">{status.error}</p>}
        {!on ? (
          <section aria-label="What AI tools can do">
            <ul className="mcp-abilities">{ABILITIES.map((a) => <li key={a.title}><Icon name={a.icon} size={18} /><strong>{a.title}</strong><span className="muted">{a.text}</span></li>)}</ul>
            <button className="primary" onClick={() => void save({ enabled: true })}>Turn on MCP</button>
          </section>
        ) : (
          <>
            <section aria-label="What to share">
              <header><h3>1. Share a connection</h3></header>
              {!profiles.length && <p className="muted">Add a connection first.</p>}
              <div className="share-list">
                {profiles.map((p) => (
                  <div key={p.id} className="share-row">
                    <EngineTile profile={p} size={26} />
                    <span><strong>{p.name}</strong><span className="muted">{p.environment}</span></span>
                    {status.access[p.id] && p.engine !== 'redis' && <button className="quiet" aria-label={`Keep parts of ${p.name} private`} title={hidesAnything(hiddenOn(p.id)) ? `Hidden: ${[...hiddenOn(p.id).tables, ...hiddenOn(p.id).columns].join(', ')}` : 'Choose tables and columns that AI tools never see'} onClick={() => setHiding(p)}><Icon name="lock" />{hidesAnything(hiddenOn(p.id)) ? `${hiddenOn(p.id).tables.length + hiddenOn(p.id).columns.length} private` : 'Keep parts private'}</button>}
                    <select aria-label={`Access to ${p.name}`} value={status.access[p.id] ?? 'none'} onChange={(e) => setAccess(p.id, e.target.value as AiAccess | 'none')}>
                      <option value="none">Not shared</option>
                      <option value="read">Read only</option>
                      {!p.readOnly && <option value="approve">Read, and ask me before changes</option>}
                    </select>
                  </div>
                ))}
              </div>
              <p className="muted small">Rows that a tool reads are sent to the AI service behind it. Share only what may leave this computer.</p>
            </section>
            <section aria-label="Connect an AI tool">
              <header><h3>2. Connect an AI tool</h3></header>
              {status.temporaryLocation && <p className="outcome" role="alert">Move Storelight to your Applications folder and open it from there first. macOS is running it from a temporary place.</p>}
              <ul className="mcp-clients">
                {clients.map((c) => (
                  <li key={c.id} aria-label={CLIENTS[c.id]}>
                    <strong>{CLIENTS[c.id]}</strong>
                    <span className="muted">{{ missing: 'Not found on this computer', none: 'Adds Storelight to its settings', added: 'Added. Quit it and open it again to see Storelight.', outdated: 'It would start another copy of Storelight' }[c.state]}</span>
                    {c.state === 'added' ? <button disabled={busy} onClick={() => void change(c, false)}>Remove</button>
                      : <button disabled={busy || c.state === 'missing' || status.temporaryLocation} onClick={() => void change(c, true)}>{c.state === 'outdated' ? 'Update' : 'Add'}</button>}
                  </li>
                ))}
                <li aria-label="VS Code"><strong>VS Code</strong><span className="muted">Opens VS Code, which asks you to install it</span><button disabled={status.temporaryLocation} onClick={() => void attempt(() => api.addToVsCode())}>Add</button></li>
                {Object.entries(COMMANDS).map(([id, c]) => (
                  <li key={id} aria-label={c.name}><strong>{c.name}</strong><code>{`${c.add} ${line}`}</code><button onClick={() => copy(`${c.add} ${line}`)}>Copy command</button></li>
                ))}
              </ul>
              <details>
                <summary>Another tool</summary>
                <p className="muted">Most tools read their MCP servers from a JSON file. Add this to it, then restart the tool.</p>
                <div className="snippet"><code className="block">{json}</code><button className="icon-button" aria-label="Copy setup" onClick={() => copy(json)}><Icon name="copy" /></button></div>
              </details>
            </section>
            <section aria-label="Try it">
              <header><h3>3. Ask</h3></header>
              <ul className="mcp-examples">{EXAMPLES.map((e) => { const text = e.replace('{name}', shared[0]?.name ?? 'Shop'); return <li key={e}><span>{text}</span><button className="icon-button" aria-label={`Copy “${text}”`} title="Copy" onClick={() => copy(text)}><Icon name="copy" /></button></li> })}</ul>
              <p className="muted small">In Claude, Storelight also adds ready-made commands: explore, check-up, faster-query and dashboard.</p>
            </section>
            <section aria-label="Recent activity">
              <header><h3>What AI tools ran</h3></header>
              {!recent.length ? <p className="muted">Nothing yet. Every statement shows up here and stays in History.</p> : (
                <ul className="mcp-recent">
                  {recent.map((h) => (
                    <li key={h.id} data-bad={h.ok ? undefined : ''}>
                      <button className="link" title="Open in a query" onClick={() => newQuery({ title: 'From AI', sql: h.sql, database: h.database, connectionId: profiles.some((p) => p.id === h.connectionId) ? h.connectionId : null })}><code>{h.sql.replace(/\s+/g, ' ').slice(0, 200)}</code></button>
                      <span className="muted">{h.ok ? (h.rows === null ? 'Done' : `${h.rows} ${h.rows === 1 ? 'row' : 'rows'}`) : (h.error ?? 'Failed')}</span>
                      <span className="muted num">{h.source}, {new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
      {hiding && <PrivateDialog profile={hiding} hidden={hiddenOn(hiding.id)} onClose={() => setHiding(null)} onSave={(h) => { void save({ hidden: { ...status.hidden, [hiding.id]: h } }); setHiding(null) }} />}
    </div>
  )
}

/** Names that AI tools are kept away from on one connection. */
function PrivateDialog({ profile, hidden, onSave, onClose }: { profile: ProfileSummary; hidden: Hidden; onSave: (h: Hidden) => void; onClose: () => void }): ReactElement {
  const [columns, setColumns] = useState(hidden.columns.join('\n'))
  const [tables, setTables] = useState(hidden.tables.join('\n'))
  const documents = profile.engine === 'mongodb'
  return (
    <Modal title={`Keep parts of ${profile.name} private`} width={520} onClose={onClose} footer={<><span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => onSave({ tables: readNames(tables), columns: readNames(columns) })}>Save</button></>}>
      <p className="muted">AI tools and Ask AI cannot read these on their own. One name on each line.</p>
      <label className="field"><span>{documents ? 'Fields' : 'Columns'}, in any {documents ? 'collection' : 'table'}</span><textarea autoFocus rows={5} spellCheck={false} placeholder={'email\nphone\nsalary'} value={columns} onChange={(e) => setColumns(e.target.value)} /></label>
      <label className="field"><span>Whole {documents ? 'collections' : 'tables'}</span><textarea rows={3} spellCheck={false} placeholder="payroll" value={tables} onChange={(e) => setTables(e.target.value)} /></label>
      <p className="muted small">This goes by name. If a view shows a column under another name, add that name too. For the strongest protection, connect with a database account that cannot read them.</p>
    </Modal>
  )
}
