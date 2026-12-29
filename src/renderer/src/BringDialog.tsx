import { useEffect, useState, type ReactElement } from 'react'
import type { Brought, BroughtConnection } from '../../shared/bring'
import { isFile } from '../../shared/types'
import { formatCount } from './actions'
import { sendCommand } from './commands'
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
  /** The programs whose scripts come along as saved queries. */
  const [scripts, setScripts] = useState<ReadonlySet<string>>(new Set())
  const [problem, setProblem] = useState('')
  const here = new Set(getState().profiles.map(placeOf))
  const known = (c: BroughtConnection): boolean => here.has(placeOf(c.profile))
  const keyOf = (s: Brought, i: number): string => `${s.path}\n${i}`

  const add = (more: Brought[]): void => {
    setSources((now) => [...(now ?? []).filter((s) => !more.some((m) => m.path === s.path)), ...more])
    setScripts((now) => new Set([...now, ...more.filter((s) => s.queries?.length).map((s) => s.path)]))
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
    // A query that is here under the same name with the same text was brought over before.
    const have = new Set((await api.savedQueries()).map((q) => `${q.name}\n${q.sql}`))
    let queries = 0
    for (const s of sources ?? []) {
      if (!scripts.has(s.path)) continue
      for (const q of s.queries ?? []) {
        const name = `${s.from} / ${q.name}`
        if (have.has(`${name}\n${q.sql}`)) continue
        try {
          await api.saveQuery({ id: crypto.randomUUID(), name, sql: q.sql, connectionId: null, database: '' })
          queries++
        } catch (error) { failed.push(`${name}: ${errorInfo(error).message}`) }
      }
    }
    setState({ profiles: await api.listProfiles() })
    setBusy(false)
    const said = [done ? (done === 1 ? '1 connection' : `${formatCount(done)} connections`) : '', queries ? (queries === 1 ? '1 saved query' : `${formatCount(queries)} saved queries`) : ''].filter(Boolean).join(' and ')
    if (said) toast(`Added ${said}.${done ? ' Passwords are asked for when you connect.' : ''}`, 'good')
    if (failed.length) { setChosen(new Set()); setProblem(failed.join('\n')) } else onClose()
  }
  const toggle = (keys: string[], on: boolean): void => setChosen((now) => { const next = new Set(now); for (const k of keys) { if (on) next.add(k); else next.delete(k) } return next })
  const total = (sources ?? []).reduce((n, s) => n + s.connections.length + (s.queries?.length ?? 0), 0)
  const wanted = (sources ?? []).reduce((n, s) => n + (scripts.has(s.path) ? (s.queries?.length ?? 0) : 0), 0)

  const none = sources !== null && !total
  return (
    <Modal title="Bring over connections" width={640} onClose={() => { if (!busy) onClose() }} footer={
      <>
        <button className={none ? 'primary' : undefined} disabled={busy} onClick={() => void pick()}>Choose a file</button>
        <button disabled={busy} onClick={() => { onClose(); sendCommand('move-in') }}>From Storelight on another computer</button>
        <span className="grow" />
        <button disabled={busy} onClick={onClose}>Cancel</button>
        {!none && <button className="primary" disabled={busy || (!chosen.size && !wanted)} onClick={() => void save()}>{busy ? 'Adding' : `Add ${[chosen.size || !wanted ? (chosen.size === 1 ? '1 connection' : `${formatCount(chosen.size)} connections`) : '', wanted ? (wanted === 1 ? '1 query' : `${formatCount(wanted)} queries`) : ''].filter(Boolean).join(' and ')}`}</button>}
      </>
    }>
      {sources === null ? <p className="muted">Looking for other database programs on this computer</p>
        : !total ? <p>Nothing was found in the usual places. Choose the file of another program yourself: <code>data-sources.json</code> of DBeaver, <code>Connections.plist</code> of TablePlus, <code>dataSources.xml</code> in the <code>.idea</code> folder of a DataGrip project, <code>connections.xml</code> of MySQL Workbench, a connection file of MongoDB Compass, a file made with <em>Export Servers</em> in pgAdmin, or <code>pg_service.conf</code>.</p>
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
              {!!s.queries?.length && <div><label title={s.queries.slice(0, 30).map((q) => q.name).join('\n')}><input type="checkbox" checked={scripts.has(s.path)} disabled={busy} onChange={(e) => setScripts((now) => { const next = new Set(now); if (e.target.checked) next.add(s.path); else next.delete(s.path); return next })} /><span className="bring-name"><strong>{s.queries.length === 1 ? '1 script' : `${formatCount(s.queries.length)} scripts`}, as saved queries</strong><span className="muted small">{s.queries.slice(0, 3).map((q) => q.name).join(', ')}{s.queries.length > 3 ? ' and more' : ''}</span></span></label></div>}
            </div>
          </section>
        )
      })}
      {problem && <p className="bad small" role="alert" style={{ whiteSpace: 'pre-line' }}>{problem}</p>}
    </Modal>
  )
}
