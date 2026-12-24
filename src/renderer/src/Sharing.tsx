import { useEffect, useState, type ReactElement } from 'react'
import type { SharedKind } from '../../shared/sharing'
import { ask } from './dialogs'
import { Icon } from './icons'
import { api } from './request'
import { loadSnippets } from './snippets'
import { attempt, getState, setState, useApp } from './state'

const pick = async (): Promise<string | null> => {
  const folder = (await attempt(() => api.pickSharedFolder())) ?? null
  setState({ sharedFolder: folder })
  return folder
}

/** Tells where the things of a list are kept, and changes the folder for the shared ones. */
export function SharedFooter({ changed }: { changed: () => void }): ReactElement {
  const folder = useApp((s) => s.sharedFolder)
  useEffect(() => void attempt(async () => setState({ sharedFolder: await api.sharedFolder() })), [])
  const refresh = (): void => { changed(); void loadSnippets().catch(() => {}) }
  const leave = async (): Promise<void> => {
    if (!(await ask({ title: 'Stop using the shared folder?', confirm: 'Stop', body: <p>What is shared leaves your lists. Its files stay in the folder, and come back when you choose it again.</p> }))) return
    await attempt(() => api.leaveSharedFolder())
    setState({ sharedFolder: null })
    refresh()
  }
  if (!folder) return <><span className="muted">Kept only on this computer</span><button className="quiet" title="Keep queries, notebooks and dashboards as files that others can use too" onClick={() => void pick().then((f) => f && refresh())}>Share through a folder</button></>
  return (
    <div className="shared-with">
      <span className="muted" title={folder}>Shared folder: {folder.split(/[\\/]/).at(-1) || folder}</span>
      <button className="quiet" onClick={() => void pick().then(refresh)}>Change</button>
      <button className="quiet" onClick={() => void leave()}>Stop</button>
    </div>
  )
}

/** Moves one thing to the shared folder, or back to this computer. */
export function ShareButton({ kind, item, changed }: { kind: SharedKind; item: { id: string; name: string; shared?: string }; changed: () => void }): ReactElement {
  const [busy, setBusy] = useState(false)
  const on = Boolean(item.shared)
  const toggle = async (): Promise<void> => {
    if (!on && !getState().sharedFolder && !(await ask({
      title: `Share ${item.name}`, confirm: 'Choose a folder',
      body: <p>Choose a folder that others can use too, such as one in a Git repository or a synced drive. {item.name} becomes a file there. Results, passwords and addresses of servers are not in it, only the name of the connection.</p>,
    }) && (await pick()))) return
    if (on && !(await ask({ title: `Stop sharing ${item.name}?`, confirm: 'Stop sharing', body: <p>It stays on this computer. Its file is removed from the shared folder, so others lose it.</p> }))) return
    setBusy(true)
    await attempt(() => api.share(kind, item.id, !on))
    setBusy(false)
    changed()
  }
  return <button className="icon-button" disabled={busy} aria-pressed={on} aria-label={`Share ${item.name}`} title={on ? 'Shared. Click to stop sharing' : 'Share'} onClick={() => void toggle()}><Icon name="share" /></button>
}
