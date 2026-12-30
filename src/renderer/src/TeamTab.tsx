import { useEffect, useState, type FormEvent, type ReactElement } from 'react'
import type { TeamTool } from '../../shared/team'
import { ACCESS_NAMES, EVERYONE, type TeamConnection, type TeamEntry, type TeamGrant, type TeamPerson, type TeamRequest } from '../../shared/team'
import type { Hidden } from '../../shared/types'
import { hidesAnything, readNames } from '../../shared/privacy'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { ConnectionDialog } from './ConnectionDialog'
import { ask, Modal } from './dialogs'
import { FormDialog, Forms } from './Forms'
import { Icon } from './icons'
import { Rehearsed } from './Rehearse'
import { api, errorInfo } from './request'
import { Actions, KeysAndVisits, Reach } from './TeamAdmin'
import { Sql } from './Sql'
import { attempt, getState, newQuery, profileOf, setState, toast, useApp, type TeamTab as Tab } from './state'
import { openTeam, teamApi } from './team'

export const when = (at: number): string => {
  const day = new Date(at).toDateString() === new Date().toDateString() ? '' : `${new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' })}, `
  return day + new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}
const NOTHING: Hidden = { tables: [], columns: [] }

/** The people of a team, what they asked for and what they did. */
export function TeamTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const team = useApp((s) => s.team)
  const [turn, setTurn] = useState(0)
  useCommands({ refresh: () => setTurn((n) => n + 1) }, active)
  useEffect(() => window.bridge.onTeam?.(() => setTurn((n) => n + 1)), [])
  if (!team) return <p className="empty">Reading</p>
  const look = tab.look
  const looks = [['forms', 'Forms'], ['requests', 'Requests'], ['record', 'Record'], ['you', 'You']] as [Tab['look'], string][]
  const manages = [['connections', 'Connections'], ['people', 'People'], ['keys', 'Keys and sign-ins'], ['actions', 'Changes to the team']] as [Tab['look'], string][]
  return (
    <div className="tab-body checkup team">
      <div className="toolbar">
        <div className="segments" role="group" aria-label="Show">
          {looks.map(([l, name]) => <button key={l} aria-pressed={look === l} onClick={() => openTeam(l)}>{name}{l === 'requests' && team.waiting > 0 && <span className="count">{team.waiting}</span>}</button>)}
        </div>
        {team.me.admin && <div className="segments" role="group" aria-label="Admin">
          <span className="segments-name" aria-hidden="true">Admin</span>
          {manages.map(([l, name]) => <button key={l} aria-pressed={look === l} onClick={() => openTeam(l)}>{name}</button>)}
        </div>}
        <span className="grow" />
        {look === 'forms' && team.me.admin && <button className="primary" onClick={() => setState({ sharing: { type: 'form', form: null } })}><Icon name="plus" />New form</button>}
        {look === 'connections' && <button className="primary" onClick={() => setState({ sharing: { type: 'edit', connection: null } })}><Icon name="plus" />Add a connection</button>}
        {look === 'people' && !tab.person && <button className="primary" onClick={() => setState({ sharing: { type: 'invite' } })}><Icon name="plus" />Invite someone</button>}
      </div>
      <div className="checkup-page">
        {look === 'forms' ? <Forms turn={turn} open={tab.form} admin={team.me.admin} /> : look === 'requests' ? <Requests turn={turn} /> : look === 'record' ? <Record turn={turn} /> : look === 'people' && tab.person && team.me.admin ? <Reach key={tab.person} id={tab.person} turn={turn} me={team.me.id} /> : look === 'keys' && team.me.admin ? <KeysAndVisits turn={turn} /> : look === 'actions' && team.me.admin ? <Actions turn={turn} /> : look === 'people' && team.me.admin ? <People turn={turn} me={team.me} /> : look === 'connections' && team.me.admin ? <Connections turn={turn} /> : <You me={team.me} turn={turn} />}
      </div>
    </div>
  )
}

const STATES: Record<TeamRequest['state'], string> = { waiting: 'Waiting', saved: 'Saved', declined: 'Declined', withdrawn: 'Taken back', failed: 'Failed' }

function Requests({ turn }: { turn: number }): ReactElement {
  const [all, setAll] = useState<TeamRequest[] | null>(null)
  const load = (): void => void attempt(() => teamApi.teamRequests()).then((r) => r && setAll(r))
  useEffect(load, [turn])
  if (!all) return <p className="empty">Reading</p>
  const groups: [string, TeamRequest[]][] = [['For you to answer', all.filter((r) => r.mayAnswer)], ['Waiting for someone else', all.filter((r) => r.state === 'waiting' && !r.mayAnswer)], ['Answered', all.filter((r) => r.state !== 'waiting')]]
  if (!all.length) return <div className="empty"><p><strong>No requests yet</strong></p><p>When someone may only change data after a second person agrees, their change shows up here with every row before and after.</p></div>
  return <>{groups.filter(([, list]) => list.length).map(([name, list]) => (
    <section key={name} aria-label={name}><header><h3>{name}</h3><span className="count">{list.length}</span></header>
      {list.map((r) => <Request key={r.id} request={r} changed={load} />)}
    </section>
  ))}</>
}

function Request({ request: r, changed }: { request: TeamRequest; changed: () => void }): ReactElement {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const answer = async (allow: boolean): Promise<void> => {
    if (allow && r.environment === 'production' && !(await ask({ title: `Save this in ${r.connectionName}?`, confirm: 'Save it', danger: true, typeToConfirm: r.connectionName, body: <p>{r.connectionName} is marked as production.</p> }))) return
    setBusy(true)
    setProblem('')
    try {
      const next = await teamApi.answerTeam(r.id, allow, note)
      if (next.state === 'failed') setProblem(next.error ?? 'It failed.')
      else toast(allow ? 'Saved' : 'Declined', allow ? 'good' : 'info')
    } catch (error) { setProblem(errorInfo(error).message) } finally { setBusy(false); changed() }
  }
  const body = (
    <>
      <p className="reason">{r.reason}</p>
      <Sql className="block" engine={r.engine} text={r.sql} />
      {r.dangers.map((d) => <p key={d} className="risk">{d}</p>)}
      {r.report ? <><p className="muted">{r.state === 'waiting' ? 'It ran once and was taken back. A yes saves exactly this, or nothing if the data has changed by then.' : 'This is what it did when it was asked for.'}</p><Rehearsed report={r.report} /></>
        : r.state === 'waiting' && <p className="muted">This could not be tried first, because it changes more than rows. It runs when someone says yes, and cannot be undone here.</p>}
      {r.error && <p className="bad">{r.error}</p>}
      {r.note && <p>{r.byName} wrote: {r.note}</p>}
    </>
  )
  const title = <><strong>{r.mine ? 'You' : r.personName}{r.tool ? `, with ${r.tool}` : ''}</strong> <span>in {r.connectionName}{r.database ? `, ${r.database}` : ''}{r.form ? `, with the form ${r.form}` : ''}</span><span className="grow" /><span className="muted">{r.state === 'waiting' ? when(r.at) : `${STATES[r.state]}${r.byName ? ` by ${r.byName}` : ''}, ${when(r.doneAt ?? r.at)}`}</span></>
  if (r.state !== 'waiting') return <details className="team-request" data-state={r.state}><summary>{title}</summary>{body}</details>
  return (
    <article className="team-request" data-env={r.environment} aria-label={`Change by ${r.tool ?? r.personName}`}>
      <header>{title}</header>
      {body}
      {problem && <p className="bad" role="alert">{problem}</p>}
      <footer>
        {r.mayAnswer ? <>
          <input aria-label="A note" placeholder="A note, if you like" value={note} onChange={(e) => setNote(e.target.value)} />
          <button disabled={busy} onClick={() => void answer(false)}>Decline</button>
          <button className={r.environment === 'production' ? 'danger' : 'primary'} disabled={busy} onClick={() => void answer(true)}>{busy ? 'Working' : 'Yes, save it'}</button>
        </> : r.mine && <><span className="grow" /><button disabled={busy} onClick={() => void attempt(() => teamApi.withdrawTeam(r.id)).then(changed)}>Take it back</button></>}
      </footer>
    </article>
  )
}

function Record({ turn }: { turn: number }): ReactElement {
  const [search, setSearch] = useState('')
  const [changes, setChanges] = useState(true)
  const [all, setAll] = useState<TeamEntry[] | null>(null)
  const load = (): void => void attempt(() => teamApi.teamRecord(search, changes)).then((r) => r && setAll(r))
  useEffect(() => { const timer = setTimeout(load, 150); return () => clearTimeout(timer) }, [turn, search, changes])
  const undo = async (e: TeamEntry): Promise<void> => {
    if (!(await ask({ title: 'Take this change back?', confirm: 'Take it back', danger: profileOf(e.connectionId)?.environment === 'production', body: <><p>The rows in {e.connectionName} go back to how they were before {e.personName} changed them. If one of them was changed since, nothing happens.</p></> }))) return
    const count = await attempt(() => teamApi.undoTeam(e.id))
    if (count !== undefined) toast(`Put back ${formatCount(count)} ${count === 1 ? 'row' : 'rows'}`, 'good')
    load()
  }
  return (
    <>
      <div className="team-filter">
        <div className="search"><Icon name="search" size={14} /><input aria-label="Search the record" placeholder="Search statements, people and connections" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <label className="check"><input type="checkbox" checked={changes} onChange={(e) => setChanges(e.target.checked)} />Only changes</label>
      </div>
      {!all ? <p className="empty">Reading</p> : !all.length ? <p className="empty">{search ? 'Nothing matches.' : changes ? 'Nothing was changed yet.' : 'Nothing was run yet.'}</p> : (
        <ul className="team-record">{all.map((e) => (
          <li key={e.id} data-bad={e.ok ? undefined : ''}>
            <details>
              <summary><code>{e.sql.replace(/^-- /, '').replace(/\s+/g, ' ').slice(0, 200)}</code><span className="muted">{e.personName}{e.tool ? ` with ${e.tool}` : ''} in {e.connectionName}, {when(e.at)}. {e.ok ? (e.rows === null ? 'Done' : `${formatCount(e.rows)} ${e.rows === 1 ? 'row' : 'rows'}`) : 'Failed'}{e.form && e.sql !== `-- ${e.form}` ? `. With the form ${e.form}` : ''}{e.approvedBy ? `. ${e.approvedBy} said yes` : ''}{e.undo === 'done' ? '. Taken back' : ''}</span></summary>
              <Sql className="block" engine={profileOf(e.connectionId)?.engine} text={e.sql} />
              {e.reason && <p>Why: {e.reason}</p>}
              {e.error && <p className="bad">{e.error}</p>}
              {e.changed && <Rehearsed report={{ token: '', sql: e.sql, tables: e.changed, notes: [] } as unknown as Parameters<typeof Rehearsed>[0]['report']} />}
              {e.undoneBy && <p className="muted">{e.undoneBy} took this back.</p>}
              <div className="person-actions">{profileOf(e.connectionId) && <button className="quiet" onClick={() => newQuery({ title: 'From the record', sql: e.sql, database: e.database, connectionId: e.connectionId })}>Open in a query</button>}</div>
            </details>
            {e.undo === 'possible' ? <button className="quiet" onClick={() => void undo(e)}><Icon name="undo" />Undo</button> : <span />}
          </li>
        ))}</ul>
      )}
      {all?.length === 300 && <p className="muted small">The newest 300 are shown. Search to find older ones.</p>}
    </>
  )
}

function Connections({ turn }: { turn: number }): ReactElement {
  const [all, setAll] = useState<TeamConnection[] | null>(null)
  const [people, setPeople] = useState<TeamPerson[]>([])
  useEffect(() => void attempt(() => Promise.all([teamApi.teamConnections(), teamApi.teamPeople()])).then((r) => { if (r) { setAll(r[0]); setPeople(r[1]) } }), [turn])
  const remove = async ({ profile }: TeamConnection): Promise<void> => {
    if (await ask({ title: `Remove ${profile.name}?`, confirm: 'Remove connection', danger: true, body: <p>Everyone loses it, and its password is deleted from the server. The database itself is not touched, and the record stays.</p> })) await attempt(() => teamApi.removeTeamConnection(profile.id))
  }
  const nameOf = (g: TeamGrant): string => (g.person === EVERYONE ? 'Everyone' : people.find((p) => p.id === g.person)?.name ?? 'Someone who left')
  if (!all) return <p className="empty">Reading</p>
  if (!all.length) return <div className="empty"><p><strong>No connections yet</strong></p><p>Add one, then choose who may read, who may ask for changes and who may make them. Its password stays on the server.</p></div>
  return (
    <ul className="team-list">{all.map((c) => (
      <li key={c.profile.id} aria-label={c.profile.name}>
        <strong>{c.profile.name}</strong>
        <span className="muted">{c.grants.length ? c.grants.map((g) => `${nameOf(g)}: ${g.access === 'none' ? 'nothing' : ACCESS_NAMES[g.access].toLowerCase()}${g.approves ? ', says yes to others' : ''}${hidesAnything(g.hidden) || g.hidden.cover ? ', some of it hidden' : ''}`).join('. ') : 'Nobody may use it yet'}</span>
        <span className="actions">
          <button className="quiet" onClick={() => setState({ sharing: { type: 'access', connection: c } })}>Who may use it</button>
          <button className="icon-button" aria-label={`Edit ${c.profile.name}`} title="Edit" onClick={() => setState({ sharing: { type: 'edit', connection: c } })}><Icon name="edit" /></button>
          <button className="icon-button" aria-label={`Remove ${c.profile.name}`} title="Remove" onClick={() => void remove(c)}><Icon name="trash" /></button>
        </span>
      </li>
    ))}</ul>
  )
}

const inviteLink = (token: string): string => `${location.origin}/#invite=${token}`
async function showLink(name: string, token: string): Promise<void> {
  const company = getState().team?.company
  if (company?.only) {
    if (await ask({ title: `${name} can sign in`, confirm: 'Copy address', dismiss: 'Close', width: 520, body: <><p>Tell {name} to open this address and sign in with {company.name}. It needs no link and no password.</p><code className="block">{location.origin}</code></> }) && await attempt(async () => { await api.copy(location.origin); return true })) toast('Copied', 'good')
    return
  }
  const link = inviteLink(token)
  if (await ask({ title: `A link for ${name}`, confirm: 'Copy link', dismiss: 'Close', width: 520, body: <><p>Send this to {name} yourself. It opens once, within 7 days, and lets whoever has it choose the password.{company && ` Or they sign in with ${company.name} at ${location.origin}, without the link.`}</p><code className="block">{link}</code></> }) && await attempt(async () => { await api.copy(link); return true })) toast('Copied', 'good')
}

function People({ turn, me }: { turn: number; me: TeamPerson }): ReactElement {
  const [all, setAll] = useState<TeamPerson[] | null>(null)
  const company = useApp((s) => s.team?.company)
  const load = (): void => void attempt(() => teamApi.teamPeople()).then((p) => p && setAll(p))
  useEffect(load, [turn])
  const change = async (p: TeamPerson, next: Parameters<typeof teamApi.changePerson>[1]): Promise<void> => { await attempt(() => teamApi.changePerson(p.id, next)); load() }
  const remove = async (p: TeamPerson): Promise<void> => {
    if (await ask({ title: `Remove ${p.name}?`, confirm: 'Remove', danger: true, body: <p>{p.name} is signed out at once and loses every connection. What they did stays in the record.</p> })) { await attempt(() => teamApi.removePerson(p.id)); load() }
  }
  if (!all) return <p className="empty">Reading</p>
  return (
    <ul className="team-list">{all.map((p) => (
      <li key={p.id} aria-label={p.name}>
        <strong><button className="link" title="Everything this person can reach" onClick={() => openTeam('people', p.id)}>{p.name}</button>{p.id === me.id && <span className="muted"> (you)</span>}</strong>
        <span className="muted">{p.email}{p.state === 'invited' ? '. Has not signed in yet' : p.state === 'off' ? '. May not sign in' : ''}</span>
        <span className="actions">
          <label className="check" title="Manages people and connections, and sees the whole record"><input type="checkbox" checked={p.admin} onChange={(e) => void change(p, { admin: e.target.checked })} />Administrator</label>
          {p.state !== 'off' && !(company?.only && !p.email.endsWith('@localhost')) && <button className="quiet" title="For a first visit, or a forgotten password" onClick={() => void attempt(() => teamApi.renewInvite(p.id)).then((token) => { if (token) void showLink(p.name, token) })}>New link</button>}
          {p.id !== me.id && <><button className="quiet" onClick={() => void change(p, { off: p.state !== 'off' })}>{p.state === 'off' ? 'Allow again' : 'Turn off'}</button>
            <button className="icon-button" aria-label={`Remove ${p.name}`} title="Remove" onClick={() => void remove(p)}><Icon name="trash" /></button></>}
        </span>
      </li>
    ))}</ul>
  )
}

function You({ me, turn }: { me: TeamPerson; turn: number }): ReactElement {
  const [old, setOld] = useState('')
  const [next, setNext] = useState('')
  const company = useApp((s) => s.team?.company)
  const change = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (await attempt(async () => { await teamApi.changePassword(old, next); return true })) window.bridge.leaveTeam?.()
  }
  return (<>
    <section aria-label="You">
      <header><h3>{me.name}</h3><span className="grow" /><button onClick={() => window.bridge.leaveTeam?.()}>Sign out</button></header>
      <p className="muted">{me.email}{me.admin ? ', an administrator' : ''}</p>
      {!me.password || (company?.only && !me.email.endsWith('@localhost')) ? <p className="muted">{company ? `You sign in with ${company.name}, so there is no password to change here.` : 'You have no password here. An administrator can give you a link to choose one.'}</p> : <form className="team-password" onSubmit={(e) => void change(e)}>
        <input type="text" autoComplete="username" value={me.email} readOnly hidden />
        <label className="field"><span>Old password</span><input type="password" autoComplete="current-password" value={old} onChange={(e) => setOld(e.target.value)} /></label>
        <label className="field"><span>New password, at least 10 characters</span><input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} /></label>
        <button disabled={!old || next.length < 10}>Change password</button>
        <p className="muted small">You are signed out everywhere, and sign in with the new one.</p>
      </form>}
    </section>
    <AiTools turn={turn} />
  </>)
}

/** The AI tools that work in the name of this person. */
function AiTools({ turn }: { turn: number }): ReactElement {
  const [all, setAll] = useState<TeamTool[]>([])
  const load = (): void => void attempt(() => teamApi.teamTools()).then((t) => t && setAll(t))
  useEffect(load, [turn])
  const remove = async (t: TeamTool): Promise<void> => {
    if (await ask({ title: `Remove ${t.name}?`, confirm: 'Remove', danger: true, body: <p>Its key stops working at once. What it did stays in the record.</p> })) { await attempt(() => teamApi.removeTool(t.id)); load() }
  }
  return (
    <section aria-label="AI tools" className="team-tools">
      <header><h3>AI tools</h3><span className="grow" /><button onClick={() => setState({ sharing: { type: 'tool' } })}><Icon name="plus" />Connect an AI tool</button></header>
      <p className="muted">Claude, Cursor and others can work here in your name. They can never do more than you, and you or someone else says yes to each change.</p>
      {all.length > 0 && <ul className="team-list">{all.map((t) => (
        <li key={t.id} aria-label={t.name}><strong>{t.name}</strong>
          <span className="muted">{t.changes ? 'Reads, and asks for changes' : 'Only reads'}{t.connections.length ? `, in ${t.connections.map((c) => profileOf(c)?.name ?? 'a removed connection').join(', ')}` : ''}. {t.used ? `Last used ${when(t.used)}` : 'Not used yet'}</span>
          <span className="actions"><button className="icon-button" aria-label={`Remove ${t.name}`} title="Remove" onClick={() => void remove(t)}><Icon name="trash" /></button></span>
        </li>
      ))}</ul>}
    </section>
  )
}

function ToolDialog({ onClose }: { onClose: () => void }): ReactElement {
  const team = useApp((s) => s.team)!
  const profiles = useApp((s) => s.profiles)
  const usable = profiles.filter((p) => team.access[p.id]?.ai)
  const [name, setName] = useState('Claude Code')
  const [changes, setChanges] = useState(false)
  const [only, setOnly] = useState<string[]>(usable.map((p) => p.id))
  const [token, setToken] = useState('')
  const [problem, setProblem] = useState('')
  const make = async (): Promise<void> => {
    try { setToken((await teamApi.makeTool(name, changes, only.length === usable.length ? [] : only)).token); window.dispatchEvent(new Event('team-changed')) } catch (error) { setProblem(errorInfo(error).message) }
  }
  const at = `${location.origin}/mcp`
  const ways: [string, string][] = token ? [
    ['For Claude Code, run this', `claude mcp add --transport http storelight-team ${at} --header "Authorization: Bearer ${token}"`],
    ['For Cursor and others, put this in their settings for MCP', JSON.stringify({ mcpServers: { 'storelight-team': { url: at, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)],
  ] : []
  if (token) return (
    <Modal title={`Connect ${name}`} width={640} onClose={onClose} footer={<><span className="grow" /><button className="primary" onClick={onClose}>Done</button></>}>
      <p>This key is shown only now. Whoever has it can do what you allowed, so treat it like a password.</p>
      {ways.map(([label, text]) => <section key={label} aria-label={label} className="tool-way"><header><strong>{label}</strong><span className="grow" /><button className="quiet" onClick={() => void attempt(async () => { await api.copy(text); return true }).then((ok) => { if (ok) toast('Copied', 'good') })}><Icon name="copy" />Copy</button></header><code className="block">{text}</code></section>)}
    </Modal>
  )
  return (
    <Modal title="Connect an AI tool" width={520} onClose={onClose} footer={<><span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" disabled={!name.trim() || (usable.length > 0 && !only.length)} onClick={() => void make()}>Make a key</button></>}>
      <label className="field"><span>Name</span><input autoFocus value={name} onChange={(e) => setName(e.target.value)} /></label>
      {usable.length ? <fieldset className="form-people"><legend>What it may use</legend>{usable.map((p) => <label key={p.id} className="check"><input type="checkbox" checked={only.includes(p.id)} onChange={(e) => setOnly(e.target.checked ? [...only, p.id] : only.filter((x) => x !== p.id))} />{p.name}</label>)}</fieldset>
        : <p className="risk">AI tools may not use any of your connections yet. An administrator allows it under Connections, Who may use it.</p>}
      <label className="check"><input type="checkbox" checked={changes} onChange={(e) => setChanges(e.target.checked)} />It may ask for changes. A person says yes to each one</label>
      <p className="muted small">The rows that it reads go to the service behind it, such as Anthropic or OpenAI.</p>
      {problem && <p className="bad" role="alert">{problem}</p>}
    </Modal>
  )
}

/** The dialogs with which an administrator shares a connection or lets someone in. */
export function SharingDialogs(): ReactElement | null {
  const sharing = useApp((s) => s.sharing)
  const close = (): void => setState({ sharing: null })
  if (sharing?.type === 'edit') return <ConnectionDialog existing={sharing.connection?.profile ?? null} team={{ grants: sharing.connection?.grants ?? null, ai: sharing.connection?.ai ?? false, done: (connection) => setState({ sharing: sharing.connection ? null : { type: 'access', connection } }) }} onClose={close} />
  if (sharing?.type === 'access') return <AccessDialog key={sharing.connection.profile.id} connection={sharing.connection} onClose={close} />
  if (sharing?.type === 'tool') return <ToolDialog onClose={close} />
  if (sharing?.type === 'form') return <FormDialog form={sharing.form} from={sharing.from} onClose={close} />
  return sharing?.type === 'invite' ? <InviteDialog onClose={close} /> : null
}

function InviteDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [admin, setAdmin] = useState(false)
  const company = useApp((s) => s.team?.company)
  const [problem, setProblem] = useState('')
  const invite = async (): Promise<void> => {
    try {
      const { person, token } = await teamApi.invitePerson(name, email, admin)
      onClose()
      openTeam('people')
      window.dispatchEvent(new Event('team-changed'))
      await showLink(person.name, token)
    } catch (error) { setProblem(errorInfo(error).message) }
  }
  return (
    <Modal title="Invite someone" onClose={onClose} footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={!name.trim() || !email.trim()} onClick={() => void invite()}>{company?.only ? 'Invite' : 'Make a link'}</button></>}>
      <form onSubmit={(e) => { e.preventDefault(); void invite() }}>
        <label className="field"><span>Name</span><input autoFocus value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field"><span>Email address, to sign in with</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label className="check"><input type="checkbox" checked={admin} onChange={(e) => setAdmin(e.target.checked)} />Administrator, who manages people and connections</label>
        <button type="submit" hidden />
      </form>
      <p className="muted small">{company ? `They sign in with the ${company.name} account that has this address. Nothing is sent.` : 'Nothing is sent. You get a link to pass on.'}</p>
      {problem && <p className="bad" role="alert">{problem}</p>}
    </Modal>
  )
}

/** Who may do what with one connection. */
function AccessDialog({ connection, onClose }: { connection: TeamConnection; onClose: () => void }): ReactElement {
  const [people, setPeople] = useState<TeamPerson[]>([])
  const [grants, setGrants] = useState<TeamGrant[]>(connection.grants)
  const [ai, setAi] = useState(connection.ai)
  const [hiding, setHiding] = useState<string | null>(null)
  const [problem, setProblem] = useState('')
  useEffect(() => void attempt(() => teamApi.teamPeople()).then((p) => p && setPeople(p)), [])
  const of = (person: string): TeamGrant | undefined => grants.find((g) => g.person === person)
  const set = (person: string, change: Partial<TeamGrant>): void => setGrants((all) => [...all.filter((g) => g.person !== person), { person, access: 'read', approves: false, hidden: NOTHING, ...of(person), ...change }])
  const save = async (): Promise<void> => {
    const { savedSecrets: _saved, ...profile } = connection.profile
    try { await teamApi.saveTeamConnection(profile, {}, grants, ai); onClose() } catch (error) { setProblem(errorInfo(error).message) }
  }
  const nobody = !grants.some((g) => g.approves) && grants.some((g) => g.access === 'ask')
  const alone = grants.filter((g) => g.approves).length === 1 && grants.find((g) => g.approves)!.person !== EVERYONE
  return (
    <Modal title={`Who may use ${connection.profile.name}`} width={720} onClose={onClose} footer={<><span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => void save()}>Save</button></>}>
      <p className="muted">What a person gets by name counts instead of what everyone gets. Nobody sees the password.</p>
      <div className="team-access">
        {[{ id: EVERYONE, name: 'Everyone' }, ...people.filter((p) => p.state !== 'off')].map((p) => {
          const g = of(p.id)
          return (
            <div key={p.id} role="group" aria-label={p.name}>
              <strong>{p.name}</strong>
              <select aria-label={`What ${p.name} may do`} value={g?.access ?? ''} onChange={(e) => (e.target.value ? set(p.id, { access: e.target.value as TeamGrant['access'], ...(e.target.value === 'none' ? { approves: false } : {}) }) : setGrants(grants.filter((x) => x.person !== p.id)))}>
                <option value="">{p.id === EVERYONE ? 'Nothing' : of(EVERYONE) ? 'The same as everyone' : 'Nothing'}</option>
                {p.id !== EVERYONE && (of(EVERYONE) || g?.access === 'none') && <option value="none">Nothing at all</option>}
                {Object.entries(ACCESS_NAMES).map(([a, label]) => <option key={a} value={a}>{label}</option>)}
              </select>
              <label className="check"><input type="checkbox" disabled={!g || g.access === 'none'} checked={g?.approves ?? false} onChange={(e) => set(p.id, { approves: e.target.checked })} />Says yes to others</label>
              <button className="quiet" disabled={!g || g.access === 'none'} aria-expanded={hiding === p.id} onClick={() => setHiding(hiding === p.id ? null : p.id)}>{g && (hidesAnything(g.hidden) || g.hidden.cover) ? 'Some hidden' : 'Hide some'}</button>
              {hiding === p.id && g && (
                <div className="team-hide">
                  <label className="field"><span>Tables that {p.name === 'Everyone' ? 'nobody' : p.name} {p.name === 'Everyone' ? 'sees' : 'does not see'}</span><input defaultValue={g.hidden.tables.join(', ')} placeholder="salaries, payments" onChange={(e) => set(p.id, { hidden: { ...g.hidden, tables: readNames(e.target.value) } })} /></label>
                  <label className="field"><span>Columns, in any table</span><input defaultValue={g.hidden.columns.join(', ')} placeholder="email, phone" onChange={(e) => set(p.id, { hidden: { ...g.hidden, columns: readNames(e.target.value) } })} /></label>
                </div>
              )}
            </div>
          )
        })}
      </div>
      <label className="check"><input type="checkbox" checked={ai} onChange={(e) => setAi(e.target.checked)} />People may let their AI tools use it, within what they may do themselves</label>
      {nobody ? <p className="risk">Someone has to ask before a change, but nobody here says yes to others.</p> : alone && grants.some((g) => g.access === 'ask') && <p className="muted small">Only one person says yes here, so nobody can answer when that person asks.</p>}
      {connection.profile.readOnly && <p className="muted">This connection is read-only, so nobody can change anything.</p>}
      {problem && <p className="bad" role="alert">{problem}</p>}
    </Modal>
  )
}

/** Sends a change to someone who may say yes, with a reason. */
export function AskTeamDialog({ connection, database, sql, onClose }: { connection: string; database: string; sql: string; onClose: () => void }): ReactElement {
  const profile = profileOf(connection)!
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [sent, setSent] = useState<TeamRequest | null>(null)
  const send = async (): Promise<void> => {
    setBusy(true)
    setProblem('')
    try { setSent(await teamApi.askTeam(connection, database, sql, reason)) } catch (error) { setProblem(errorInfo(error).message) } finally { setBusy(false) }
  }
  return (
    <Modal title={sent ? 'Sent' : 'Ask for this change'} width={820} onClose={() => { if (!busy) onClose() }} footer={sent
      ? <><button onClick={() => void attempt(async () => { await teamApi.withdrawTeam(sent.id); return true }).then((ok) => { if (ok) { toast('Taken back'); onClose() } })}>Take it back</button><span className="grow" /><button className="primary" onClick={onClose}>Close</button></>
      : <><span className="grow" /><button disabled={busy} onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !reason.trim()} onClick={() => void send()}>{busy ? 'Trying it' : 'Ask'}</button></>}>
      <Sql className="block faster-sql" engine={profile.engine} text={sql} />
      {sent ? <>
        <p>Someone else now sees this, and you hear when they answer.{sent.report ? ' This is what it does:' : ''}</p>
        {sent.report && <Rehearsed report={sent.report} />}
      </> : <>
        <p>In <strong>{profile.name}</strong>, someone else says yes before a change is saved. They see every row before and after.</p>
        <label className="field"><span>Why is it needed?</span><textarea autoFocus rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      </>}
      {problem && <p className="bad" role="alert">{problem}</p>}
    </Modal>
  )
}
