import { useEffect, useState, type FormEvent, type ReactElement } from 'react'
import { MOST_LAYOUTS, readLayouts } from '../../shared/columnLayout'
import { MOVE_KINDS, MOVE_PASSWORD, type MoveCounts, type MoveKind, type MovePreview } from '../../shared/moving'
import { isFile } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { EngineLogo } from './icons'
import { api, errorInfo } from './request'
import { attempt, getState, setState, toast } from './state'

const LAYOUTS = 'column-layouts'
const NAMES: Record<MoveKind | 'connections', [string, string]> = {
  connections: ['connection', 'connections'], queries: ['saved query', 'saved queries'], dashboards: ['dashboard', 'dashboards'], notebooks: ['notebook', 'notebooks'], schedules: ['schedule', 'schedules'],
  checks: ['table with checks', 'tables with checks'], words: ['list of your words', 'lists of your words'], plugins: ['plugin', 'plugins'], places: ['place for alerts', 'places for alerts'],
}
const said = (n: number, kind: MoveKind | 'connections'): string => `${formatCount(n)} ${NAMES[kind][n === 1 ? 0 : 1]}`
const upper = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** Writes everything that is kept here to one file that a password opens. */
export function MoveOutDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [counts, setCounts] = useState<MoveCounts | null>(null)
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [secrets, setSecrets] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  useEffect(() => { void attempt(() => api.moveCounts()).then((c) => { if (c) setCounts(c) }) }, [])
  const ready = password.length >= MOVE_PASSWORD && password === again
  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (!ready || busy) return
    setBusy(true)
    setProblem('')
    try {
      const path = await api.moveOut(password, secrets, localStorage.getItem(LAYOUTS) ?? '')
      if (path) { toast(`Saved ${path.split(/[\\/]/).at(-1)!}. Open it on the other computer with the same password.`, 'good'); onClose() }
    } catch (error) { setProblem(errorInfo(error).message) } finally { setBusy(false) }
  }
  const all = counts ? (['connections', ...MOVE_KINDS] as const).filter((k) => counts[k]) : []
  return (
    <Modal title="Take everything to another computer" width={520} onClose={() => { if (!busy) onClose() }} footer={<><span className="grow" /><button disabled={busy} onClick={onClose}>Cancel</button><button className="primary" form="move-out" disabled={!ready || busy}>{busy ? 'Saving' : 'Save the file'}</button></>}>
      <p>One file takes along what Storelight keeps here. Nobody can read it without the password that you choose.</p>
      <ul className="move-list">{all.map((k) => <li key={k}>{upper(said(counts![k], k))}</li>)}<li>Settings, shortcuts and how you arranged columns</li></ul>
      <form id="move-out" onSubmit={(e) => void save(e)}>
        {!!counts?.passwords && <label className="check"><input type="checkbox" checked={secrets} onChange={(e) => setSecrets(e.target.checked)} /><span>{'Take the saved passwords along too'}</span></label>}
        <div className="row">
          <label className="field"><span>Password for the file, at least 10 characters</span><input type="password" autoFocus autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
          <label className="field"><span>The same again</span><input type="password" autoComplete="new-password" value={again} aria-invalid={again.length >= password.length && again !== password} onChange={(e) => setAgain(e.target.value)} /></label>
        </div>
      </form>
      <p className="muted small">If you forget the password, the file cannot be opened. History, open tabs, paired phones, AI access and the keys of AI services stay here.</p>
      {problem && <p className="bad small" role="alert">{problem}</p>}
    </Modal>
  )
}

/** Opens such a file, shows what is in it, and adds what is chosen. */
export function MoveInDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [found, setFound] = useState<MovePreview | null>(null)
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set())
  const [kinds, setKinds] = useState<ReadonlySet<MoveKind>>(new Set())
  const [settings, setSettings] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const doing = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setProblem('')
    try { await work() } catch (error) { setProblem(errorInfo(error).message) } finally { setBusy(false) }
  }
  const pick = (): Promise<void> => doing(async () => {
    const next = await api.pickMove()
    if (next) { setName(next); setFound(null); setPassword('') }
  })
  const open = (e: FormEvent): void => {
    e.preventDefault()
    if (password) void doing(async () => {
      const next = await api.openMove(password)
      setPassword('')
      setChosen(new Set(next.connections.filter((c) => !c.known).map((c) => c.profile.id)))
      setKinds(new Set(MOVE_KINDS.filter((k) => next.fresh[k] > 0)))
      // On a computer that is new to Storelight, the old settings are wanted. On another one, someone chose those that are there.
      setSettings(next.settings && !getState().profiles.length)
      setFound(next)
    })
  }
  const bring = (): Promise<void> => doing(async () => {
    const done = await api.moveIn({ connections: [...chosen], kinds: [...kinds], settings })
    const mine = readLayouts(localStorage.getItem(LAYOUTS))
    const have = new Set(mine.map(([place]) => place))
    localStorage.setItem(LAYOUTS, JSON.stringify([...mine, ...readLayouts(done.layouts).filter(([place]) => !have.has(place))].slice(0, MOST_LAYOUTS)))
    setState({ profiles: await api.listProfiles(), ...(settings ? { settings: await api.getSettings() } : {}) })
    const parts = (['connections', ...MOVE_KINDS] as const).filter((k) => done.counts[k] > 0).map((k) => said(done.counts[k], k))
    toast(parts.length ? `Added ${parts.join(', ').replace(/, ([^,]*)$/, ' and $1')}.${done.counts.connections > done.counts.passwords ? ' Passwords that are missing are asked for when you connect.' : ''}` : 'Nothing was missing here.', 'good')
    if (done.unsaved) toast('This computer has no keychain that Storelight can use, so the passwords were not saved.', 'bad')
    if (done.failed.length) toast(`These could not be added: ${done.failed.join(', ')}`, 'bad')
    onClose()
  })
  const flip = <T,>(set: ReadonlySet<T>, item: T): ReadonlySet<T> => { const next = new Set(set); if (!next.delete(item)) next.add(item); return next }
  const offered = found ? MOVE_KINDS.filter((k) => found.counts[k] > 0) : []

  return (
    <Modal title="Bring in from another computer" width={600} onClose={() => { if (!busy) onClose() }} footer={
      <>
        {name && <button disabled={busy} onClick={() => void pick()}>Choose another file</button>}
        <span className="grow" />
        <button disabled={busy} onClick={onClose}>Cancel</button>
        {!name ? <button className="primary" autoFocus disabled={busy} onClick={() => void pick()}>Choose the file</button>
          : !found ? <button className="primary" form="move-in" disabled={busy || !password}>{busy ? 'Opening' : 'Open'}</button>
            : <button className="primary" disabled={busy || (!chosen.size && !kinds.size && !settings)} onClick={() => void bring()}>{busy ? 'Adding' : 'Add these'}</button>}
      </>
    }>
      {!name && <p>On the other computer, choose <strong>Take everything to another computer</strong> in the File menu or in the search. It makes one file. Bring that file here, and choose it.</p>}
      {name && !found && <form id="move-in" onSubmit={open}>
        <p><strong>{name}</strong></p>
        <label className="field"><span>The password of the file</span><input type="password" autoFocus autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
      </form>}
      {found && <>
        <p className="muted">{`Made on ${new Date(found.at).toLocaleString()}. Nothing that is here already is changed.`}</p>
        {found.connections.length > 0 && <section className="bring">
          <strong>Connections</strong>
          <div className="copy-tables">
            {found.connections.map(({ profile: p, known, password: has }) => (
              <div key={p.id}>
                <label><input type="checkbox" checked={chosen.has(p.id)} disabled={busy || known} onChange={() => setChosen(flip(chosen, p.id))} /><EngineLogo engine={p.engine} size={18} />
                  <span className="bring-name"><strong>{p.name}</strong><span className="muted small">{isFile(p.engine) ? p.file : `${p.user ? `${p.user}@` : ''}${p.host}:${p.port}${p.database ? `/${p.database}` : ''}`}</span>
                    {p.before && <span className="small bad" title={p.before.command}>{`Runs a command before it connects: ${p.before.command}`}</span>}</span></label>
                <span className="small muted">{known ? 'Already here' : has ? 'With its password' : ''}</span>
              </div>
            ))}
          </div>
        </section>}
        {(offered.length > 0 || found.settings) && <section className="bring">
          <strong>Everything else</strong>
          <div className="copy-tables">
            {offered.map((k) => (
              <div key={k}>
                <label><input type="checkbox" checked={kinds.has(k)} disabled={busy || !found.fresh[k]} onChange={() => setKinds(flip(kinds, k))} /><span>{upper(said(found.fresh[k] || found.counts[k], k))}</span></label>
                <span className="small muted">{!found.fresh[k] ? 'Already here' : k === 'schedules' ? 'They arrive turned off' : ''}</span>
              </div>
            ))}
            {found.settings && <div><label><input type="checkbox" checked={settings} disabled={busy} onChange={(e) => setSettings(e.target.checked)} /><span>Settings and shortcuts</span></label><span className="small muted">In place of those here</span></div>}
          </div>
        </section>}
      </>}
      {problem && <p className="bad small" role="alert">{problem}</p>}
    </Modal>
  )
}
