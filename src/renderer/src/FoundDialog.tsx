import { useEffect, useState, type ReactElement } from 'react'
import type { Discovered, FoundServer } from '../../shared/found'
import { connect } from './actions'
import { Modal, withKeychain } from './dialogs'
import { EngineLogo } from './icons'
import { api, errorInfo } from './request'
import { newQuery, setState, toast } from './state'

/** Shows the database servers that run on this computer, and opens one with a click. */
export function FoundDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [found, setFound] = useState<Discovered | null>(null)
  const [busy, setBusy] = useState('')
  const [problem, setProblem] = useState('')
  const look = async (): Promise<void> => {
    setFound(null)
    setProblem('')
    try { setFound(await api.discover()) } catch (error) { setProblem(errorInfo(error).message) }
  }
  useEffect(() => void look(), [])
  const open = async (s: FoundServer): Promise<void> => {
    setBusy(s.key)
    setProblem('')
    try {
      let id = s.known
      if (!id) {
        const added = await withKeychain(() => api.addFound(s.key))
        if (!added) return
        id = added.value.profile.id
        setState({ profiles: await api.listProfiles() })
        if (added.value.unsaved) toast('There is no keychain here to keep the password in, so enter it yourself.')
      }
      onClose()
      if (await connect(id)) newQuery({ connectionId: id })
    } catch (error) { setProblem(errorInfo(error).message) } finally { setBusy('') }
  }
  const none = found && !found.servers.length
  return (
    <Modal title="Databases on this computer" width={620} onClose={() => { if (!busy) onClose() }} footer={
      <>
        <button disabled={busy !== '' || (!found && !problem)} onClick={() => void look()}>Look again</button>
        <span className="grow" />
        <button disabled={busy !== ''} onClick={onClose}>Close</button>
      </>
    }>
      {!found && !problem && <p className="muted" role="status"><span className="spinner" /> Looking for servers that run here</p>}
      {none && <p>No database server answers on this computer{found.containers ? ', and none runs in Docker' : ''}. Start one, then look again.</p>}
      {found && found.servers.length > 0 && (
        <div className="copy-tables servers" role="list">
          {found.servers.map((s) => (
            <div key={s.key} role="listitem" aria-label={s.name}>
              <EngineLogo engine={s.engine} size={22} />
              <span className="grow">
                <strong>{s.name}</strong>
                <span className="muted small">{s.closed ?? <>{s.user && `${s.user}@`}{s.host}:{s.port}{s.database && `/${s.database}`}{s.image && `, ${s.image}`}</>}</span>
              </span>
              {!s.closed && <button disabled={busy !== ''} onClick={() => void open(s)}>{busy === s.key ? 'Connecting' : s.known ? 'Open' : 'Connect'}</button>}
            </div>
          ))}
        </div>
      )}
      {found && !none && <p className="muted small">{found.containers ? 'For a container, Storelight uses the user and password that it was started with, and keeps them like any other.' : 'Docker did not answer, so only servers outside of containers are listed.'} Nothing outside of this computer is searched.</p>}
      {problem && <p className="bad" role="alert">{problem}</p>}
    </Modal>
  )
}
