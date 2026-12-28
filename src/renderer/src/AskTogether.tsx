import { useState, type ReactElement } from 'react'
import { MOST_TOGETHER, type AssistantStatus } from '../../shared/assistant'
import { hasSchemas } from '../../shared/types'
import { connect, queryFiles } from './actions'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { profileOf, toast, useApp } from './state'

/** A database that a question also goes to. An empty name is the one that the connection opens with. */
export interface Also { connection: string; database: string }

const key = (connection: string): string => `ask-also-${connection}`
export function savedAlso(connection: string | null): Also[] {
  if (!connection) return []
  try {
    const all = JSON.parse(localStorage.getItem(key(connection)) ?? '[]') as Also[]
    return all.filter((a) => typeof a.connection === 'string' && typeof a.database === 'string' && profileOf(a.connection))
  } catch { return [] }
}
export function saveAlso(connection: string, also: Also[]): void {
  if (also.length) localStorage.setItem(key(connection), JSON.stringify(also))
  else localStorage.removeItem(key(connection))
}

/** Chooses the databases that one question may be answered from. */
export function AskTogetherDialog({ connection, chosen, status, service, onDone, onClose }: { connection: string; chosen: Also[]; status: AssistantStatus; service: string; onDone: (also: Also[], status: AssistantStatus) => void; onClose: () => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const connected = useApp((s) => s.connected)
  const [also, setAlso] = useState(chosen)
  const [busy, setBusy] = useState(false)
  const here = profiles.find((p) => p.id === connection)
  const full = also.length >= MOST_TOGETHER - 1
  const pick = async (id: string, yes: boolean): Promise<void> => {
    if (!yes) return setAlso((all) => all.filter((a) => a.connection !== id))
    // Its databases are known only once it is connected.
    if (await connect(id)) setAlso((all) => (all.some((a) => a.connection === id) ? all : [...all, { connection: id, database: '' }]))
  }
  const files = async (): Promise<void> => { const id = await queryFiles(false); if (id) await pick(id, true) }
  const save = async (): Promise<void> => {
    setBusy(true)
    try {
      let now = status
      for (const id of also.length ? [connection, ...also.map((a) => a.connection)] : []) if (!now.explores.includes(id)) now = await api.setExploring(id, true)
      onDone(also, now)
    } catch (error) {
      toast(errorInfo(error).message, 'bad')
      setBusy(false)
    }
  }
  return (
    <Modal title="Ask several databases at once" width={540} onClose={onClose} footer={<>
      <button disabled={full} onClick={() => void files()}><Icon name="table" />Add Excel or CSV files…</button>
      <span className="grow" />
      <button onClick={onClose}>Cancel</button>
      <button className="primary" disabled={busy} onClick={() => void save()}>{also.length ? 'Allow and use' : 'Done'}</button>
    </>}>
      <p>One question can then be answered from {here?.name ?? 'this connection'} and from those you tick, together. Rows that have to be joined are read to this computer and joined here.</p>
      <ul className="ask-places">
        {profiles.filter((p) => p.id !== connection).map((p) => {
          const mine = also.find((a) => a.connection === p.id)
          const info = connected[p.id]
          const databases = mine && info && info.databases.length > 1 ? info.databases : []
          return (
            <li key={p.id}>
              <label className="check"><input type="checkbox" checked={Boolean(mine)} disabled={!mine && full} onChange={(e) => void pick(p.id, e.target.checked)} />{p.name}{p.environment === 'production' && <span className="muted small">production</span>}</label>
              {databases.length > 0 && (
                <select aria-label={`Database of ${p.name}`} value={mine!.database || info!.database} onChange={(e) => setAlso((all) => all.map((a) => (a.connection === p.id ? { ...a, database: e.target.value } : a)))}>
                  {!info!.database && !hasSchemas(p.engine) && <option value="">Choose a database</option>}
                  {databases.map((d) => <option key={d}>{d}</option>)}
                </select>
              )}
            </li>
          )
        })}
      </ul>
      {profiles.length < 2 && <p className="muted">There is no other connection yet. Add a file here, or make a connection first.</p>}
      {also.length > 0 && <p>Ask AI may then run queries that only read on each of them, and decides by itself which tables to read. The rows of its answers are sent to {service}. Each query is shown with the answer and kept in History.</p>}
      <p className="muted small">Up to {MOST_TOGETHER} databases. To take the permission back, open a query on that connection and untick “Let it run read-only queries here”.</p>
    </Modal>
  )
}
