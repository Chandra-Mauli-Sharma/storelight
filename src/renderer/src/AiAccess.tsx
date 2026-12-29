import { useEffect, useState, type ReactElement } from 'react'
import { nameOfTool } from '../../shared/aiRules'
import { limitsAnything, NO_LIMITS, TOOLS_TO_CHOOSE } from '../../shared/aiLimits'
import { TRUST_MINUTES, type AiLimits } from '../../shared/types'
import type { AiAccess, AiClient, AiClientId, AiSettings, AiStatus, ApprovalRequest, Hidden, HistoryEntry, ProfileSummary } from '../../shared/types'
import { hidesAnything, NOTHING_HIDDEN, readNames } from '../../shared/privacy'
import { Affects } from './Affects'
import { RehearseApproval } from './Rehearse'
import { AiReplay } from './AiReplay'
import { AiReport } from './AiReport'
import { AiRulesDialog } from './AiRules'
import { ask, Modal } from './dialogs'
import { Icon, type IconName } from './icons'
import { api } from './request'
import { EngineTile } from './Sidebar'
import { Sql } from './Sql'
import { attempt, newQuery, toast, useApp } from './state'

/** Asks the person to allow a change that an AI tool wants to make. */
export function askApproval(request: ApprovalRequest): void {
  const ended = new AbortController()
  const stop = window.bridge.onApprovalEnded((id) => { if (id === request.id) ended.abort() })
  const production = request.environment === 'production'
  let trust = false
  void ask({
    title: `${request.client} wants to change ${request.connectionName}`, confirm: 'Allow', dismiss: 'Decline', width: 620, danger: true, signal: ended.signal,
    ...(production ? { typeToConfirm: request.connectionName } : {}),
    body: (
      <>
        {production && <p className="risk">{request.connectionName} is marked as production.</p>}
        <p>Its reason: “{request.reason}”</p>
        {request.parts && <p>{request.parts.length} changes that are saved together, or not at all:</p>}
        {request.parts ? <ol className="parts">{request.parts.map((part, i) => <li key={i}><code className="block">{part.sql}</code>{part.affects && <Affects affected={part.affects} />}</li>)}</ol> : <code className="block tall">{request.sql}</code>}
        {request.parts && <p className="muted">The rows are shown as they are before the first change.</p>}
        <RehearseApproval request={request}>{request.affects && <Affects affected={request.affects} />}</RehearseApproval>
        {request.dangers.map((d) => <p key={d} className="risk">{d}</p>)}
        {request.canTrust && <label className="check"><input type="checkbox" onChange={(e) => { trust = e.target.checked }} />Also allow its other small changes to {request.connectionName} for {TRUST_MINUTES} minutes</label>}
        <p className="muted">{request.database ? `Runs in ${request.database}. ` : ''}Check the SQL itself, because the reason is written by the AI tool.</p>
      </>
    ),
  }).then((answer) => {
    stop()
    if (!ended.signal.aborted) void api.answerApproval(request.id, answer !== null, answer !== null && trust).catch(() => {})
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
    const next = await attempt(() => api.saveAi({ enabled: status.enabled, access: status.access, hidden: status.hidden ?? {}, limits: status.limits ?? NO_LIMITS, rules: status.rules ?? [], ...change }))
    onChange(next ?? status)
  }
  const setAccess = (id: string, value: AiAccess | 'none'): void => {
    const { [id]: _old, ...rest } = status!.access
    void save({ access: value === 'none' ? rest : { ...rest, [id]: value } })
  }
  const [limiting, setLimiting] = useState(false)
  const [ruling, setRuling] = useState(false)
  const limited = limitsAnything(status?.limits)
  const putBack = async (h: HistoryEntry): Promise<void> => {
    const look = await attempt(() => api.aiUndoSql(h.id))
    if (!look) return
    const profile = profiles.find((p) => p.id === h.connectionId)
    const production = profile?.environment === 'production'
    const yes = await ask({
      title: `Undo what ${h.source} did to ${look.table}?`, width: 680, danger: production, confirm: production ? 'Undo in production' : 'Undo the change',
      body: (
        <>
          <p>{production && <><strong>{profile!.name}</strong> is marked as production. </>}{look.removes ? 'This takes out the rows that were added, and puts any others back as they were.' : 'This puts the rows back as they were.'} If someone changed one of them after that, nothing is changed.</p>
          {look.cascades && <p className="muted">Rows of other tables that were deleted along with these do not come back.</p>}
          {look.pointedAt && <p className="muted">Rows of other tables that now point to the added ones can stop this, or be deleted along with them.</p>}
          <Sql className="block tall" engine={profile?.engine} text={look.sql.map((s) => `${s};`).join('\n')} />
        </>
      ),
    })
    if (!yes) return
    const count = await attempt(() => api.undoAi(h.id))
    if (count === undefined) return
    toast(`Put back ${count} ${count === 1 ? 'row' : 'rows'}`, 'good')
    void api.aiHistory().then(setRecent, () => {})
  }
  const [reporting, setReporting] = useState(false)
  const [replaying, setReplaying] = useState(false)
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
        <p className="mcp-intro">Ask about your data in Claude, Cursor or another AI tool. It works through Storelight, while this app is open. It sees only the connections you share, never your passwords, and it can change data only when you allow it here.</p>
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
                    {status.access[p.id] && p.engine !== 'redis' && <button className="quiet" aria-label={`Keep parts of ${p.name} private`} title={hidesAnything(hiddenOn(p.id)) ? `Hidden: ${[...hiddenOn(p.id).tables, ...hiddenOn(p.id).columns].join(', ')}` : 'Choose tables and columns that AI tools never see'} onClick={() => setHiding(p)}><Icon name="lock" />{hidesAnything(hiddenOn(p.id)) ? `${hiddenOn(p.id).tables.length + hiddenOn(p.id).columns.length} private` : hiddenOn(p.id).cover ? 'Personal data covered' : 'Keep parts private'}</button>}
                    <select aria-label={`Access to ${p.name}`} value={status.access[p.id] ?? 'none'} onChange={(e) => setAccess(p.id, e.target.value as AiAccess | 'none')}>
                      <option value="none">Not shared</option>
                      <option value="read">Read only</option>
                      {!p.readOnly && <option value="approve">Read, and ask me before changes</option>}
                    </select>
                  </div>
                ))}
              </div>
              {status.trusts.map((t) => (
                <p key={t.id} className="mcp-trust" role="status"><Icon name="schedule" /><span>{t.client} may make small changes to {t.connectionName} until {new Date(t.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} without asking.</span><button onClick={() => void attempt(() => api.endTrust(t.id)).then((s) => s && onChange(s))}>Stop</button></p>
              ))}
              <div className="mcp-limits"><button className="quiet" onClick={() => setLimiting(true)}><Icon name="settings" />{limited ? 'Limits are set' : 'Set limits'}</button><span className="muted small">{limited ? limitText(status.limits!) : 'Choose which tools AI may use, and how many rows it gets at once.'}</span></div>
              <div className="mcp-limits"><button className="quiet" onClick={() => setRuling(true)}><Icon name="lock" />Rules for each AI tool</button><span className="muted small">{status.rules?.length ? status.rules.map((r) => nameOfTool(r.tool)).join(', ') : 'Say what one tool may see and change, and when it may work.'}</span></div>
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
              <ul className="mcp-examples">{EXAMPLES.map((e) => { const text = e.replace('{name}', (shared[0] ?? profiles[0])?.name ?? 'Shop'); return <li key={e}><span>{text}</span><button className="icon-button" aria-label={`Copy “${text}”`} title="Copy" onClick={() => copy(text)}><Icon name="copy" /></button></li> })}</ul>
              <p className="muted small">In Claude, Storelight also adds ready-made commands: explore, check-up, faster-query and dashboard.</p>
            </section>
            <section aria-label="Recent activity">
              <header><h3>What AI tools ran</h3>{recent.some((h) => h.session) && <button className="quiet" title="Step by step, with what a tool saw and changed" onClick={() => setReplaying(true)}><Icon name="play" />Replay</button>}{recent.length > 0 && <button className="quiet" onClick={() => setReporting(true)}><Icon name="download" />Report</button>}</header>
              {!recent.length ? <p className="muted">Nothing yet. Every statement shows up here and stays in History.</p> : (
                <ul className="mcp-recent">
                  {recent.map((h) => (
                    <li key={h.id} data-bad={h.ok ? undefined : ''}>
                      <button className="link" title="Open in a query" onClick={() => newQuery({ title: 'From AI', sql: h.sql, database: h.database, connectionId: profiles.some((p) => p.id === h.connectionId) ? h.connectionId : null })}><code>{h.sql.replace(/\s+/g, ' ').slice(0, 200)}</code></button>
                      <span className="muted">{h.ok ? (h.rows === null ? 'Done' : `${h.rows} ${h.rows === 1 ? 'row' : 'rows'}`) : (h.error ?? 'Failed')}</span>
                      {h.undo === 'possible' ? <button className="link" onClick={() => void putBack(h)}>Undo</button> : h.undo === 'done' ? <span className="muted">Undone</span> : <span />}
                      <span className="muted num">{h.source}, {new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
      {limiting && <LimitsDialog limits={status.limits ?? NO_LIMITS} onClose={() => setLimiting(false)} onSave={(limits) => { void save({ limits }); setLimiting(false) }} />}
      {ruling && <AiRulesDialog rules={status.rules ?? []} tools={[...new Set([...status.clients, ...recent.map((h) => h.source!)])]} connections={shared} onClose={() => setRuling(false)} onSave={(rules) => { void save({ rules }); setRuling(false) }} />}
      {replaying && <AiReplay onClose={() => { setReplaying(false); void api.aiHistory().then(setRecent, () => {}) }} />}
      {reporting && <AiReport onClose={() => setReporting(false)} />}
      {hiding && <PrivateDialog profile={hiding} hidden={hiddenOn(hiding.id)} onClose={() => setHiding(null)} onSave={(h) => { void save({ hidden: { ...status.hidden, [hiding.id]: h } }); setHiding(null) }} />}
    </div>
  )
}

const limitText = (l: AiLimits): string => [
  l.rows < NO_LIMITS.rows ? `Up to ${l.rows} ${l.rows === 1 ? 'row' : 'rows'} at once` : '', l.seconds < NO_LIMITS.seconds ? `up to ${l.seconds} seconds for a query` : '',
  l.off.length ? `off: ${TOOLS_TO_CHOOSE.filter((t) => l.off.includes(t.names[0]!)).map((t) => t.label.toLowerCase()).join(', ')}` : '',
].filter(Boolean).join(', ').replace(/^./, (c) => c.toUpperCase())

/** What all AI tools may do, whatever the connection. */
function LimitsDialog({ limits, onSave, onClose }: { limits: AiLimits; onSave: (l: AiLimits) => void; onClose: () => void }): ReactElement {
  const [l, setL] = useState(limits)
  return (
    <Modal title="Limits for AI tools" width={460} onClose={onClose} footer={<><button className="quiet" onClick={() => setL(NO_LIMITS)}>Remove all limits</button><span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => onSave(l)}>Save</button></>}>
      <label className="field"><span>Most rows in one answer</span><select value={l.rows} onChange={(e) => setL({ ...l, rows: Number(e.target.value) })}>{[10, 50, 100, 500, NO_LIMITS.rows].map((n) => <option key={n} value={n}>{n.toLocaleString('en-US')}</option>)}</select></label>
      <label className="field"><span>Longest query</span><select value={l.seconds} onChange={(e) => setL({ ...l, seconds: Number(e.target.value) })}>{[2, 5, 10, NO_LIMITS.seconds].map((n) => <option key={n} value={n}>{n} seconds</option>)}</select></label>
      <fieldset className="mcp-tools"><legend>AI tools may</legend>
        {TOOLS_TO_CHOOSE.map((t) => <label key={t.label} className="check"><input type="checkbox" checked={!l.off.includes(t.names[0]!)} onChange={(e) => setL({ ...l, off: e.target.checked ? l.off.filter((n) => !t.names.includes(n)) : [...l.off, ...t.names] })} />{t.label}</label>)}
      </fieldset>
      <p className="muted small">They can always see the tables and columns of what you share. An AI tool that is connected now may have to be restarted before its list of tools changes.</p>
    </Modal>
  )
}

/** Names that AI tools are kept away from on one connection. */
function PrivateDialog({ profile, hidden, onSave, onClose }: { profile: ProfileSummary; hidden: Hidden; onSave: (h: Hidden) => void; onClose: () => void }): ReactElement {
  const [columns, setColumns] = useState(hidden.columns.join('\n'))
  const [tables, setTables] = useState(hidden.tables.join('\n'))
  const [cover, setCover] = useState(hidden.cover === true)
  const documents = profile.engine === 'mongodb' || profile.engine === 'elastic'
  const tableName = profile.engine === 'elastic' ? ['index', 'indices'] : profile.engine === 'neo4j' ? ['label', 'labels'] : profile.engine === 'couch' ? ['database', 'databases'] : profile.engine === 'mongodb' || profile.engine === 'firestore' || profile.engine === 'qdrant' ? ['collection', 'collections'] : profile.engine === 'kafka' ? ['topic', 'topics'] : profile.engine === 'cosmos' ? ['container', 'containers'] : ['table', 'tables']
  return (
    <Modal title={`Keep parts of ${profile.name} private`} width={520} onClose={onClose} footer={<><span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => onSave({ tables: readNames(tables), columns: readNames(columns), ...(cover ? { cover: true } : {}) })}>Save</button></>}>
      <p className="muted">AI tools and Ask AI cannot read these on their own. One name on each line.</p>
      <label className="field"><span>{documents ? 'Fields' : 'Columns'}, in any {tableName[0]}</span><textarea autoFocus rows={5} spellCheck={false} placeholder={'email\nphone\nsalary'} value={columns} onChange={(e) => setColumns(e.target.value)} /></label>
      <label className="field"><span>Whole {tableName[1]}</span><textarea rows={3} spellCheck={false} placeholder="payroll" value={tables} onChange={(e) => setTables(e.target.value)} /></label>
      <label className="check"><input type="checkbox" checked={cover} onChange={(e) => setCover(e.target.checked)} />Cover names, email addresses, phone numbers and other personal data in every row they read</label>
      <p className="muted small">This goes by name, and by how values look. If a view shows a column under another name, add that name too. For the strongest protection, connect with a database account that cannot read them.</p>
    </Modal>
  )
}
