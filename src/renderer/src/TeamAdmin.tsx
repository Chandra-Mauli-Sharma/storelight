import { useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { EVERYONE, type TeamAction, type TeamGrant, type TeamKey, type TeamReach, type TeamVisit } from '../../shared/team'
import { ask } from './dialogs'
import { Icon } from './icons'
import { attempt, toast, useApp } from './state'
import { openTeam, teamApi } from './team'
import { when } from './TeamTab'

const accessWords = (access: TeamGrant['access']): string => {
  if (access === 'none') return 'Nothing at all'
  return access === 'read' ? 'May read' : access === 'ask' ? 'May read, and ask for changes' : 'May read and change'
}

/** Everything that one person can reach, with a way to end each of it. */
export function Reach({ id, turn, me }: { id: string; turn: number; me: string }): ReactElement {
  const [reach, setReach] = useState<TeamReach | null>(null)
  const [gone, setGone] = useState(false)
  const load = (): void => void attempt(() => teamApi.personReach(id)).then((r) => { if (r) setReach(r); else setGone(true) })
  useEffect(load, [turn, id])
  const back = <button className="quiet" onClick={() => openTeam('people')}><Icon name="chevron" />All people</button>
  if (gone) return <div className="team-reach">{back}<p className="empty">This person is gone.</p></div>
  if (!reach) return <p className="empty">Reading</p>
  const { person: p } = reach
  const show = async (work: () => Promise<TeamReach>): Promise<void> => { const next = await attempt(work); if (next) setReach(next); else load() }
  const clear = async (): Promise<void> => {
    if (await ask({ title: `Take everything away from ${p.name}?`, confirm: 'Take everything away', danger: true, body: <><p>{p.name} is signed out, loses every connection and every form that was given by name, and all keys of their AI tools stop working. This happens at once.</p><p>They stay in the team and can sign in again. To keep them out, turn them off under People. Forms for everyone stay as they are.</p></> })) {
      await show(() => teamApi.clearReach(p.id))
    }
  }
  const nothing = !reach.connections.some((c) => c.access || c.own === 'read' || c.own === 'ask' || c.own === 'write') && !reach.forms.some((f) => !f.everyone) && !reach.keys.length && !reach.visits.length
  return (
    <div className="team-reach">
      {back}
      <header><h2>{p.name}</h2><span className="grow" />{p.id !== me && <button className="danger" disabled={nothing} onClick={() => void clear()}>Take everything away</button>}</header>
      <p className="muted">{p.email}</p>
      {p.state === 'off' && <p className="risk">{p.name} is turned off and cannot sign in, so none of this can be used now.</p>}
      {p.admin && <p className="risk">{p.name} is an administrator, who can use every form, see the whole record, and give anyone access, also themselves.</p>}
      <section aria-label="Connections">
        <header><h3>Connections</h3></header>
        {!reach.connections.length ? <p className="muted">There are no connections yet.</p> : <ul className="team-list">{reach.connections.map((c) => (
          <li key={c.id} aria-label={c.name}>
            <strong>{c.name}</strong>
            <span className="muted">{[
              c.access ? accessWords(c.access) : 'Cannot use it',
              ...(c.access && c.own === null ? ['Like everyone'] : []),
              ...(c.approves ? ['Says yes to others'] : []), ...(c.hides ? ['Some of it is hidden'] : []), ...(c.ai ? ['AI tools may use it'] : []),
            ].join('. ')}</span>
            <span className="actions"><select aria-label={`What ${p.name} may do in ${c.name}`} value={c.own ?? ''} onChange={(e) => void show(() => teamApi.setReach(p.id, c.id, (e.target.value || null) as TeamGrant['access'] | null))}>
              <option value="">{c.everyone ? 'The same as everyone' : 'Nothing'}</option>
              {(c.everyone || c.own === 'none') && <option value="none">{accessWords('none')}</option>}
              {(['read', 'ask', 'write'] as const).map((a) => <option key={a} value={a}>{accessWords(a)}</option>)}
            </select></span>
          </li>
        ))}</ul>}
      </section>
      <section aria-label="Forms">
        <header><h3>Forms</h3></header>
        {!reach.forms.length ? <p className="muted">No form was given to {p.name}.</p> : <ul className="team-list">{reach.forms.map((f) => (
          <li key={f.id} aria-label={f.name}>
            <strong>{f.name}</strong>
            <span className="muted">{f.changes ? <>Changes data in {f.connectionName}</> : <>Reads from {f.connectionName}</>}</span>
            <span className="actions">{f.everyone ? <span className="muted" title="Edit the form to choose people by name">For everyone</span> : <button className="quiet" onClick={() => void show(() => teamApi.leaveForm(p.id, f.id))}>Take away</button>}</span>
          </li>
        ))}</ul>}
      </section>
      <Keys keys={reach.keys} changed={load} />
      <Visits visits={reach.visits} changed={load} />
    </div>
  )
}

/** The keys and sign-ins of the whole team. */
export function KeysAndVisits({ turn }: { turn: number }): ReactElement {
  const [all, setAll] = useState<{ keys: TeamKey[]; visits: TeamVisit[] } | null>(null)
  const load = (): void => void attempt(() => Promise.all([teamApi.allTools(), teamApi.allVisits()])).then((r) => r && setAll({ keys: r[0], visits: r[1] }))
  useEffect(load, [turn])
  if (!all) return <p className="empty">Reading</p>
  return <><Visits visits={all.visits} changed={load} named /><Keys keys={all.keys} changed={load} named /></>
}

const Person = ({ id, name }: { id: string; name: string }): ReactElement => <button className="link" title="Everything this person can reach" onClick={() => openTeam('people', id)}>{name}</button>

function Keys({ keys, changed, named }: { keys: TeamKey[]; changed: () => void; named?: boolean }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const end = async (k: TeamKey): Promise<void> => {
    if (await ask({ title: `End the key ${k.name} of ${k.personName}?`, confirm: 'End it', danger: true, body: <p>The AI tool or program that uses it stops working here at once. {k.personName} can make a new one while they may sign in.</p> })) { await attempt(() => teamApi.endTool(k.id)); changed() }
  }
  return (
    <section aria-label="Keys">
      <header><h3>Keys of AI tools and programs</h3><span className="count">{keys.length}</span></header>
      {!keys.length ? <p className="muted">There are no keys.</p> : <ul className="team-list">{keys.map((k) => (
        <li key={k.id} aria-label={named ? `${k.name}, ${k.personName}` : k.name}>
          {named ? <Person id={k.person} name={k.personName} /> : <strong>{k.name}</strong>}
          <span className="muted">{[
            ...(named ? [k.name] : []), k.changes ? 'Reads, and asks for changes' : 'Only reads',
            ...(k.connections.length ? [k.connections.map((c) => profiles.find((p) => p.id === c)?.name).filter(Boolean).join(', ') || `Limited to ${k.connections.length} connections`] : []),
            `Made ${when(k.made)}`, k.used ? `Last used ${when(k.used)}` : 'Not used yet', ...(k.works ? [] : ['Does not work while the person is turned off']),
          ].join('. ')}</span>
          <span className="actions"><button className="quiet" onClick={() => void end(k)}>End it</button></span>
        </li>
      ))}</ul>}
    </section>
  )
}

function Visits({ visits, changed, named }: { visits: TeamVisit[]; changed: () => void; named?: boolean }): ReactElement {
  const company = useApp((s) => s.team?.company?.name)
  const end = async (work: () => Promise<void>, done: string): Promise<void> => { if (await attempt(async () => { await work(); return true })) toast(done, 'good'); changed() }
  const everywhere = async (v: TeamVisit): Promise<void> => {
    if (await ask({ title: `Sign ${v.personName} out everywhere?`, confirm: 'Sign out everywhere', danger: true, body: <p>Every browser where {v.personName} is signed in has to sign in again. Keys of AI tools go on working.</p> })) await end(() => teamApi.endVisits(v.person), 'Signed out everywhere')
  }
  const several = new Set(visits.filter((v, i) => visits.findIndex((x) => x.person === v.person) !== i).map((v) => v.person))
  return (
    <section aria-label="Sign-ins">
      <header><h3>Signed in now</h3><span className="count">{visits.length}</span></header>
      {!visits.length ? <p className="muted">Not signed in anywhere.</p> : <ul className="team-list">{visits.map((v, i) => (
        <li key={v.id} aria-label={named ? v.personName : v.browser || 'Unknown browser'}>
          {named ? <Person id={v.person} name={v.personName} /> : <strong>{v.browser || 'Unknown browser'}</strong>}
          <span className="muted">{[
            ...(named ? [v.browser || 'Unknown browser'] : []), ...(v.address ? [`From ${v.address}`] : []), ...(v.company ? [`With ${company ?? 'a company account'}`] : []),
            `Since ${when(v.from)}`, v.here ? 'This is you, here' : `Last seen ${when(v.seen)}`,
          ].join('. ')}</span>
          <span className="actions">
            {several.has(v.person) && visits.findIndex((x) => x.person === v.person) === i && <button className="quiet" onClick={() => void everywhere(v)}>Sign out everywhere</button>}
            {!v.here && <button className="quiet" onClick={() => void end(() => teamApi.endVisit(v.id), 'Signed out')}>Sign out</button>}
          </span>
        </li>
      ))}</ul>}
    </section>
  )
}

const FIELDS: Record<string, string> = {
  name: 'Its name', host: 'The server', port: 'The port', user: 'The user', password: 'The password', database: 'The database', environment: 'Production or not', readOnly: 'Whether it only reads', tls: 'The encryption', ssh: 'The SSH tunnel',
  about: 'The description', connection: 'The connection', query: 'The query', values: 'The values to fill in', approval: 'Whether someone else says yes',
}
const others = 'Other settings'

/** One sentence for what was done. */
function said(a: TeamAction): ReactNode {
  const who = <strong>{a.personName || 'The server'}</strong>
  const about = <strong>{a.about === EVERYONE ? 'everyone' : a.about}</strong>
  const more = <strong>{a.more}</strong>
  switch (a.kind) {
    case 'invited': return <>{who} invited {about}</>
    case 'joined': return <>{who} joined with a company account</>
    case 'link': return <>{who} made a new sign-in link for {about}</>
    case 'renamed': return <>{who} renamed {more} to {about}</>
    case 'admin': return <>{who} made {about} an administrator</>
    case 'not-admin': return <>{who} made {about} no longer an administrator</>
    case 'off': return <>{who} turned {about} off</>
    case 'on': return <>{who} let {about} sign in again</>
    case 'removed': return <>{who} removed {about} from the team</>
    case 'access': return <>{who} changed what {about} may do in {more}</>
    case 'connection-added': return <>{who} added the connection {about}</>
    case 'connection-changed': return <>{who} changed the connection {about}</>
    case 'connection-removed': return <>{who} removed the connection {about}</>
    case 'ai-on': return <>{who} let AI tools use {about}</>
    case 'ai-off': return <>{who} stopped AI tools from using {about}</>
    case 'form-given': return <>{who} gave {about} the form {more}</>
    case 'form-taken': return <>{who} took the form {more} away from {about}</>
    case 'form-added': return <>{who} made the form {about}</>
    case 'form-changed': return <>{who} changed the form {about}</>
    case 'form-removed': return <>{who} removed the form {about}</>
    case 'key-made': return <>{who} made the key {about}</>
    case 'key-removed': return a.personName === a.more ? <>{who} ended their own key {about}</> : <>{who} ended the key {about} of {more}</>
    case 'signed-out': return <>{who} signed {about} out of one browser</>
    case 'signed-out-all': return <>{who} signed {about} out everywhere</>
    case 'password': return <>{who} chose a new password</>
  }
}
const terms = (g: TeamAction['before'], everyone: boolean): string => {
  if (!g) return everyone ? 'Nothing' : 'Nothing by name'
  const hidden = [...g.hidden.tables, ...g.hidden.columns]
  return [accessWords(g.access), ...(g.approves ? ['Says yes to others'] : []), ...(hidden.length ? [`Hidden: ${hidden.join(', ')}`] : []), ...(g.hidden.cover ? ['Personal data is covered'] : [])].join('. ')
}

/** Who let in whom, and who changed what someone may do. */
export function Actions({ turn }: { turn: number }): ReactElement {
  const [search, setSearch] = useState('')
  const [all, setAll] = useState<TeamAction[] | null>(null)
  useEffect(() => { const timer = setTimeout(() => void attempt(() => teamApi.teamActions(search)).then((r) => r && setAll(r)), 150); return () => clearTimeout(timer) }, [turn, search])
  return (
    <>
      <div className="team-filter"><div className="search"><Icon name="search" size={14} /><input aria-label="Search the changes to the team" placeholder="Search people, connections, forms and keys" value={search} onChange={(e) => setSearch(e.target.value)} /></div></div>
      {!all ? <p className="empty">Reading</p> : !all.length ? <p className="empty">{search ? 'Nothing matches.' : 'Nothing yet. Invitations, changes of access, and ended keys and sign-ins show up here.'}</p> : (
        <ul className="team-actions">{all.map((a) => (
          <li key={a.id}>
            <span>{said(a)}</span><time className="muted">{when(a.at)}</time>
            {a.kind === 'access' && <><span className="muted">Before: {terms(a.before, a.about === EVERYONE)}</span><span className="muted">Now: {terms(a.after, a.about === EVERYONE)}</span></>}
            {a.fields && a.fields.length > 0 && <span className="muted">{[...new Set(a.fields.map((f) => FIELDS[f] ?? others))].join('. ')}</span>}
          </li>
        ))}</ul>
      )}
      {all?.length === 300 && <p className="muted small">The newest 300 are shown. Search to find older ones.</p>}
    </>
  )
}
