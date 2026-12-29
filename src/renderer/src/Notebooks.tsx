import { useEffect, useState, type ReactElement } from 'react'
import { fromMarkdown, newCell, type Notebook } from '../../shared/notebook'
import { ask, Modal, Nothing } from './dialogs'
import { Icon } from './icons'
import { api } from './request'
import { SharedFooter, ShareButton } from './Sharing'
import { attempt, getState, openNotebook, renameNotebookTabs, toast } from './state'

const countCells = (n: Notebook): string => { const queries = n.cells.filter((c) => c.kind === 'query').length; return `${queries} ${queries === 1 ? 'query' : 'queries'}` }

export function NotebooksDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [all, setAll] = useState<Notebook[] | null>(null)
  const load = (): void => void attempt(() => api.notebooks()).then((n) => n && setAll(n))
  useEffect(load, [])
  /** The place that the person works in now is most likely the one that it is about. */
  const place = (): Pick<Notebook, 'connectionId' | 'database'> => {
    const { tabs, activeTab, connected, profiles } = getState()
    const tab = tabs.find((t) => t.id === activeTab)
    if (tab?.connectionId) return { connectionId: tab.connectionId, database: tab.database || (connected[tab.connectionId]?.database ?? '') }
    const id = profiles.find((p) => connected[p.id])?.id ?? profiles[0]?.id ?? null
    return { connectionId: id, database: id ? (connected[id]?.database ?? '') : '' }
  }
  const add = async (notebook: Notebook): Promise<void> => {
    if (await attempt(async () => { await api.saveNotebook(notebook); return true })) { openNotebook(notebook); onClose() }
  }
  const make = async (): Promise<void> => {
    const name = (await ask({ title: 'New notebook', confirm: 'Create', input: { label: 'Name', value: '' } }))?.text.trim()
    if (name) await add({ id: crypto.randomUUID(), name, ...place(), cells: [newCell('query')] })
  }
  const open = async (): Promise<void> => {
    const file = await attempt(() => api.openMarkdown())
    if (!file) return
    const at = place()
    const { name, cells } = fromMarkdown(file.content, getState().profiles.find((p) => p.id === at.connectionId)?.engine)
    if (!cells.length) return toast('This file is empty.', 'bad')
    await add({ id: crypto.randomUUID(), name: name ?? file.name, ...at, cells })
  }
  const rename = async (n: Notebook): Promise<void> => {
    const name = (await ask({ title: `Rename ${n.name}`, confirm: 'Rename', input: { label: 'Name', value: n.name } }))?.text.trim()
    if (!name || name === n.name) return
    await attempt(async () => { await api.saveNotebook({ ...n, name }); renameNotebookTabs(n.id, name) })
    load()
  }
  const remove = async (n: Notebook): Promise<void> => {
    if (!(await ask({ title: `Remove ${n.name}?`, body: <p>Its text and queries are removed{n.shared ? ', and so is its file in the shared folder' : ''}. Nothing changes in your databases.</p>, confirm: 'Remove', danger: true }))) return
    await attempt(() => api.removeNotebook(n.id))
    load()
  }
  const addNew = <button autoFocus className="primary" onClick={() => void make()}><Icon name="plus" />New notebook</button>
  const none = all?.length === 0
  return (
    <Modal title="Notebooks" width={620} onClose={onClose} footer={<><SharedFooter changed={load} /><span className="grow" /><button onClick={() => void open()}>Open a Markdown file</button>{!none && addNew}</>}>
      <div className="saved-list">
        {none && <Nothing icon="notebooks" action={addNew}><p>Write down what you look into: text, queries and their results on one page.<br />Run it again at any time, from top to bottom.</p></Nothing>}
        {all?.map((n) => (
          <div key={n.id}>
            <button onClick={() => { openNotebook(n); onClose() }}><strong>{n.name}</strong><span className="muted">{countCells(n)}</span></button>
            <ShareButton kind="notebooks" item={n} changed={load} />
            <button className="icon-button" aria-label={`Rename ${n.name}`} title="Rename" onClick={() => void rename(n)}><Icon name="edit" /></button>
            <button className="icon-button" aria-label={`Remove ${n.name}`} title="Remove" onClick={() => void remove(n)}><Icon name="trash" /></button>
          </div>
        ))}
      </div>
    </Modal>
  )
}
