import { useEffect, useRef, useState, type ReactElement } from 'react'
import { BRANCH_NAME, type DbErrorInfo, type ProfileSummary } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { getState, setState, toast } from './state'

export interface BranchTarget {
  profile: ProfileSummary
  database: string
  /** Set for a branch that is to be deleted: the database it came from. */
  origin?: string
}

/** Copies a database into a new one to try changes on, or deletes such a copy. */
export function BranchDialog({ target: { profile, database, origin }, onDone, onClose }: { target: BranchTarget; onDone: () => void; onClose: () => void }): ReactElement {
  const [name, setName] = useState(`${database.replace(/\W/g, '_').replace(/^(?=\d)/, '_').slice(0, 59)}_try`)
  const [progress, setProgress] = useState<string | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const job = useRef('')
  const drop = origin !== undefined
  const busy = progress !== null
  const valid = BRANCH_NAME.test(name)
  useEffect(() => window.bridge.onExportProgress((p) => {
    if (p.jobId === job.current) setProgress(`${formatCount(p.rows)} rows${p.note ? `, ${p.note}` : ''}`)
  }), [])

  const start = async (): Promise<void> => {
    job.current = crypto.randomUUID()
    setError(null)
    setProgress('')
    try {
      if (drop) {
        await api.dropBranch(profile.id, database)
        // What showed something of it has nothing to show any more. Text that was written stays.
        const gone = new Set(getState().tabs.filter((t) => t.type !== 'query' && t.connectionId === profile.id && t.database === database).map((t) => t.id))
        if (gone.size) setState((s) => { const tabs = s.tabs.filter((t) => !gone.has(t.id)); return { tabs, activeTab: s.activeTab && gone.has(s.activeTab) ? tabs.at(-1)?.id ?? null : s.activeTab } })
        toast(`Deleted the branch ${database}`, 'good')
      } else {
        await api.branch(profile.id, database, name, job.current)
        toast(`${name} is a branch of ${database}`, 'good')
      }
      const info = await api.info(profile.id, '').catch(() => null)
      if (info) setState((s) => ({ connected: { ...s.connected, [profile.id]: info } }))
      onDone()
      onClose()
    } catch (e) {
      setProgress(null)
      setError(errorInfo(e))
    }
  }

  return (
    <Modal title={drop ? `Delete the branch ${database}` : `Make a branch of ${database}`} width={520} onClose={() => { if (!busy) onClose() }} footer={
      <>
        {busy && <span className="exporting" role="status"><span className="spinner" /> {progress || (drop ? 'Deleting' : 'Copying')}</span>}
        <span className="grow" />
        {busy && !drop ? <button onClick={() => void api.cancelExport(job.current)}>Stop</button> : <button disabled={busy} onClick={onClose}>Cancel</button>}
        <button className={drop ? 'danger' : 'primary'} disabled={busy || (!drop && !valid)} onClick={() => void start()}>{drop ? 'Delete branch' : 'Make branch'}</button>
      </>
    }>
      {drop ? (
        <p>This deletes the database <strong>{database}</strong> on <strong>{profile.name}</strong> with everything in it, also what you changed there and have not taken over. It cannot be undone. <strong>{origin}</strong> stays as it is.</p>
      ) : (
        <>
          <p>This copies <strong>{database}</strong> with all its rows into a new database on <strong>{profile.name}</strong>. Try what you like there, compare it with {database}, and take over what you want. {database} itself is only read.</p>
          <label className="field"><span>Name of the branch</span><input value={name} disabled={busy} onChange={(e) => setName(e.target.value.trim())} /></label>
          {!valid && <p className="warn small">Use letters, digits and _ only, not a digit first, and at most 63 of them.</p>}
          <p className="muted small">The server needs room for a second copy, and your account has to be allowed to make a database. User accounts and their rights are not copied.{profile.environment === 'production' ? ' This is production, and reading a large database gives the server work.' : ''}</p>
        </>
      )}
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}
