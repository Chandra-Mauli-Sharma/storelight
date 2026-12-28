import { useEffect, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { PLACE_NAMES, placeProblem, type Place, type PlaceInput, type PlaceKind } from '../../shared/places'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { api } from './request'
import { attempt, toast } from './state'

const KINDS = Object.entries(PLACE_NAMES) as [PlaceKind, string][]
const HOW: Record<PlaceKind, string> = {
  slack: 'In Slack, make an app at api.slack.com/apps, turn on Incoming Webhooks, add one for the channel, and paste its address here.',
  teams: 'In Teams, open the menu of the channel, choose Workflows, then “Send webhook alerts to a channel”, and paste the address that you get.',
  email: 'Use the mail server of your work or your mail service. Gmail and Outlook want an app password, which you make in the settings of your account.',
}
const empty = (): PlaceInput => ({ id: crypto.randomUUID(), name: '', kind: 'slack', secret: '' })

/** Which channels and mailboxes hear an alert too. */
export function SendTo({ to, onChange }: { to: string[] | undefined; onChange: (to: string[] | undefined) => void }): ReactElement {
  const [places, setPlaces] = useState<Place[]>([])
  const [open, setOpen] = useState(false)
  const load = (): void => void attempt(() => api.places()).then((p) => p && setPlaces(p))
  useEffect(load, [])
  const turn = (id: string, on: boolean): void => {
    const next = places.map((p) => p.id).filter((p) => (p === id ? on : to?.includes(p)))
    onChange(next.length ? next : undefined)
  }
  return (
    <div className="field send-to" data-app-only role="group" aria-label="Send it to"><span>Send it to</span>
      {places.map((p) => <label key={p.id} className="check"><input type="checkbox" checked={Boolean(to?.includes(p.id))} onChange={(e) => turn(p.id, e.target.checked)} />{p.name}<span className="muted small">{p.kind === 'email' ? p.mail!.to : PLACE_NAMES[p.kind]}{p.ready ? '' : '. Enter its password again'}</span></label>)}
      <div className="row"><button type="button" onClick={() => setOpen(true)}><Icon name={places.length ? 'edit' : 'plus'} />{places.length ? 'Change places…' : 'Slack, Teams or email…'}</button></div>
      {/* Outside the form that this is in, because it has one of its own. */}
      {open && createPortal(<PlacesDialog places={places} onClose={() => { setOpen(false); load() }} onAdded={(id) => onChange([...(to ?? []), id])} />, document.body)}
    </div>
  )
}

function PlacesDialog({ places: first, onClose, onAdded }: { places: Place[]; onClose: () => void; onAdded: (id: string) => void }): ReactElement {
  const [places, setPlaces] = useState(first)
  const [editing, setEditing] = useState<PlaceInput | null>(first.length ? null : empty())
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const load = async (): Promise<void> => { const now = await attempt(() => api.places()); if (now) setPlaces(now) }
  const set = (part: Partial<PlaceInput>): void => { setEditing({ ...editing!, ...part }); setProblem(null) }
  const old = places.find((p) => p.id === editing?.id)
  const save = async (): Promise<void> => {
    const wrong = placeProblem({ ...editing!, secret: '' })
    if (wrong) return setProblem(wrong)
    setBusy(true)
    try {
      await api.savePlace(editing!)
      if (!old) onAdded(editing!.id)
      await load()
      setEditing(null)
    } catch (e) { setProblem((e as Error).message) } finally { setBusy(false) }
  }
  const test = async (p: Place): Promise<void> => {
    setBusy(true)
    if (await attempt(async () => { await api.tryPlace(p.id); return true })) toast(`A test is on its way to ${p.name}.`, 'good')
    setBusy(false)
  }
  const remove = async (p: Place): Promise<void> => {
    if (!(await ask({ title: `Remove ${p.name}?`, confirm: 'Remove', danger: true, body: <p>Schedules and alerts no longer send anything there.</p> }))) return
    await attempt(() => api.removePlace(p.id))
    await load()
  }
  const back = (): void => { setProblem(null); if (places.length) setEditing(null); else onClose() }
  if (!editing) return (
    <Modal title="Where alerts go" width={520} onClose={onClose} footer={<><button onClick={() => setEditing(empty())}><Icon name="plus" />Add a place</button><span className="grow" /><button className="primary" onClick={onClose}>Done</button></>}>
      <ul className="plugin-list">
        {places.map((p) => (
          <li key={p.id} aria-label={p.name}>
            <div><strong>{p.name}</strong><span className="muted small">{p.kind === 'email' ? p.mail!.to : PLACE_NAMES[p.kind]}</span></div>
            <button disabled={busy} onClick={() => void test(p)}>Send a test</button>
            <button className="icon-button" aria-label={`Change ${p.name}`} title="Change" onClick={() => { const { ready: _ready, ...rest } = p; setEditing({ ...rest, secret: '' }) }}><Icon name="edit" /></button>
            <button className="icon-button" aria-label={`Remove ${p.name}`} title="Remove" onClick={() => void remove(p)}><Icon name="trash" /></button>
          </li>
        ))}
      </ul>
    </Modal>
  )
  const mail = editing.mail ?? { to: '', from: '', host: '', port: 587, user: '' }
  const setMail = (part: Partial<typeof mail>): void => set({ mail: { ...mail, ...part } })
  return (
    <Modal title={old ? `Change ${old.name}` : 'Add a place'} width={520} onClose={back} footer={<>{problem && <span className="bad" role="alert">{problem}</span>}<span className="grow" /><button onClick={back}>Cancel</button><button className="primary" disabled={busy} onClick={() => void save()}>Save</button></>}>
      <form className="pin-form" onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); void save() }}>
        <div className="segments" role="group" aria-label="Kind">{KINDS.map(([k, label]) => <button key={k} type="button" aria-pressed={editing.kind === k} onClick={() => set({ kind: k, secret: '', mail: k === 'email' ? mail : undefined })}>{label}</button>)}</div>
        <p className="muted small">{HOW[editing.kind]}</p>
        <label className="field"><span>Name</span><input autoFocus value={editing.name} placeholder={editing.kind === 'email' ? 'Such as Finance' : 'Such as #sales'} onChange={(e) => set({ name: e.target.value })} /></label>
        {editing.kind === 'email' ? <>
          <label className="field"><span>To</span><input value={mail.to} placeholder="Several addresses with commas between them" onChange={(e) => setMail({ to: e.target.value })} /></label>
          <label className="field"><span>From</span><input type="email" value={mail.from} onChange={(e) => setMail({ from: e.target.value, ...(mail.user === mail.from ? { user: e.target.value } : {}) })} /></label>
          <div className="mail-server">
            <label className="field"><span>Mail server</span><input value={mail.host} placeholder="smtp.gmail.com" onChange={(e) => setMail({ host: e.target.value })} /></label>
            <label className="field"><span>Port</span><input inputMode="numeric" value={mail.port || ''} onChange={(e) => setMail({ port: Number(e.target.value.replace(/\D/g, '')) })} /></label>
          </div>
          <label className="field"><span>User name</span><input value={mail.user} placeholder="Empty if the server asks for none" onChange={(e) => setMail({ user: e.target.value })} /></label>
          {mail.user && <label className="field"><span>Password</span><input type="password" value={editing.secret} placeholder={old?.ready ? 'Saved. Leave it empty to keep it' : ''} onChange={(e) => set({ secret: e.target.value })} /></label>}
        </> : <label className="field"><span>Address of the webhook</span><input type="password" autoComplete="off" value={editing.secret} placeholder={old?.ready ? 'Saved. Leave it empty to keep it' : 'https://'} onChange={(e) => set({ secret: e.target.value })} /></label>}
        <p className="muted small">{editing.kind === 'email' ? 'The email has the name of the query or card, and its number or how many rows there are. The rows go along only when you attach the file.' : 'The message has the name of the query or card, and its number or how many rows there are. The rows stay here.'}</p>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
