import { useEffect, useState, type ReactElement } from 'react'
import type { Brought, BroughtConnection } from '../../shared/bring'
import { isFile } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { EngineLogo } from './icons'
import { api, errorInfo } from './request'
import { attempt, getState, setState, toast } from './state'

type Place = Pick<BroughtConnection['profile'], 'engine' | 'host' | 'port' | 'user' | 'database' | 'file' | 'ssh'>
const placeOf = (p: Place): string => JSON.stringify([p.engine, p.file ?? [p.host, p.port, p.database, p.ssh.enabled ? p.ssh.host : '']])

/** Brings connections over from the files of other programs. */
export function BringDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [sources, setSources] = useState<Brought[] | null>(null)
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set())
  const [users, setUsers] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const here = new Set(getState().profiles.map(placeOf))
  const known = (c: BroughtConnection): boolean => here.has(placeOf(c.profile))
  const keyOf = (s: Brought, i: number): string => `${s.path}\n${i}`

  const add = (more: Brought[]): void => {
    setSources((now) => [...(now ?? []).filter((s) => !more.some((m) => m.path === s.path)), ...more])
    setChosen((now) => new Set([...now, ...more.flatMap((s) => s.connections.flatMap((c, i) => (known(c) ? [] : [keyOf(s, i)])))]))
  }
  useEffect(() => { void attempt(() => api.findConnections()).then((found) => add(found ?? [])) }, [])
  const pick = async (): Promise<void> => {
    setProblem('')
    try {
      const found = await api.openConnections()
      if (found) add([found])
    } catch (error) { setProblem(errorInfo(error).message) }
  }
  const save = async (): Promise<void> => {
    setBusy(true)
    let done = 0
    const failed: string[] = []
    for (const s of sources ?? []) {
      for (const [i, c] of s.connections.entries()) {
        const key = keyOf(s, i)
        if (!chosen.has(key)) continue
        try {
          await api.saveProfile({ ...c.profile, id: crypto.randomUUID(), user: users[key]?.trim() ?? c.profile.user }, {}, [])
          done++
        } catch (error) { failed.push(`${c.profile.name}: ${errorInfo(error).message}`) }
      }
    }
    setState({ profiles: await api.listProfiles() })
    setBusy(false)
    if (done) toast(`Added ${done === 1 ? '1 connection' : `${formatCount(done)} connections`}. Passwords are asked for when you connect.`, 'good')
    if (failed.length) { setChosen(new Set()); setProblem(failed.join('\n')) } else onClose()
  }
  const toggle = (keys: string[], on: boolean): void => setChosen((now) => { const next = new Set(now); for (const k of keys) { if (on) next.add(k); else next.delete(k) } return next })
  const total = (sources ?? []).reduce((n, s) => n + s.connections.length, 0)

  return (
    <Modal title="Bring over connections" width={640} onClose={() => { if (!busy) onClose() }} footer={
      <>
        <button disabled={busy} onClick={() => void pick()}>Choose a file</button>
        <span className="grow" />
        <button disabled={busy} onClick={onClose}>Cancel</button>
        <button className="primary" disabled={busy || !chosen.size} onClick={() => void save()}>{busy ? 'Adding' : `Add ${chosen.size === 1 ? '1 connection' : `${formatCount(chosen.size)} connections`}`}</button>
      </>
    }>
      {sources === null ? <p className="muted">Looking for other database programs on this computer</p>
        : !total ? <p>Nothing was found in the usual places. Choose the file of another program yourself: <code>data-sources.json</code> of DBeaver, <code>Connections.plist</code> of TablePlus, <code>dataSources.xml</code> in the <code>.idea</code> folder of a DataGrip project, <code>connections.xml</code> of MySQL Workbench, a file made with <em>Export Servers</em> in pgAdmin, or <code>pg_service.conf</code>.</p>
          : <p className="muted">Passwords stay where they are. Storelight asks for each one when you connect.</p>}
      {sources?.map((s) => {
        const keys = s.connections.map((_, i) => keyOf(s, i))
        return (
          <section key={s.path} className="bring">
            <label className="check" title={s.path}><input type="checkbox" checked={keys.length > 0 && keys.every((k) => chosen.has(k))} disabled={busy || !keys.length} onChange={(e) => toggle(keys, e.target.checked)} /><strong>{s.from}</strong></label>
            <div className="copy-tables">
              {s.connections.map((c, i) => {
                const key = keyOf(s, i)
                const p = c.profile
                const note = known(c) ? 'Already here' : c.note?.replace(/^Enter the user(?:\. )?/, '')
                return (
                  <div key={key}>
                    <label><input type="checkbox" checked={chosen.has(key)} disabled={busy} onChange={(e) => toggle([key], e.target.checked)} /><EngineLogo engine={p.engine} size={18} />
                      <span className="bring-name"><strong>{p.name}</strong><span className="muted small">{isFile(p.engine) ? p.file : `${p.user ? `${p.user}@` : ''}${p.host}:${p.port}${p.database ? `/${p.database}` : ''}${p.ssh.enabled ? ` through ${p.ssh.host}` : ''}`}</span></span></label>
                    {note && <span className="small muted">{note}</span>}
                    {c.note?.startsWith('Enter the user') && <input aria-label={`User for ${p.name}`} placeholder="User" value={users[key] ?? ''} disabled={busy} onChange={(e) => setUsers({ ...users, [key]: e.target.value })} />}
                  </div>
                )
              })}
              {s.skipped.length > 0 && <div className="small muted">Left out, because Storelight cannot open them: {s.skipped.join(', ')}</div>}
            </div>
          </section>
        )
      })}
      {problem && <p className="bad small" role="alert" style={{ whiteSpace: 'pre-line' }}>{problem}</p>}
    </Modal>
  )
}
