import type { ReactElement } from 'react'
import type { MenuCommand } from '../../shared/api'
import { Modal } from './dialogs'

/** Keys with spaces between them. Mod is the Command key on a Mac, and Ctrl elsewhere. */
export type Shortcut = string

const LIST: [string, [string, Shortcut, MenuCommand?][]][] = [
  ['Find your way', [
    ['Search tables, connections and actions', 'Mod K', 'go-to'], ['Show or hide the sidebar', 'Mod B', 'sidebar'], ['Open the table under the pointer in a query', 'Mod click'], ['Two tabs side by side, or one', 'Mod \\', 'beside'], ['Next tab', 'Ctrl Tab', 'next-tab'], ['A tab by its place', 'Mod 1 to 9'],
    ['Go through the sidebar', 'Arrows'], ['Close tab', 'Mod W', 'close-tab'], ['Reopen closed tab', 'Mod Shift T', 'reopen-tab'], ['Refresh', 'Mod R', 'refresh'],
  ]],
  ['Queries', [
    ['New query', 'Mod T', 'new-query'], ['Run the statement at the cursor', 'Mod Enter', 'run'], ['Run all', 'Mod Shift Enter', 'run-all'], ['Stop', 'Mod .', 'cancel'], ['Explain', 'Mod E', 'explain'], ['Ask AI', 'Mod I', 'ask-ai'], ['Write the query that a comment asks for', 'Mod Shift I', 'write-query'],
    ['Format SQL', 'Mod Shift F', 'format'], ['Save query', 'Mod Shift S', 'save-query'], ['Select the same word again, to change both', 'Mod D'], ['A cursor on the line above or below', 'Mod Alt Arrows'], ['Select a block of text', 'Alt drag'], ['Saved queries', 'Mod Shift D', 'saved-queries'],
  ]],
  ['Rows', [['Edit a cell', 'Enter'], ['Select more cells', 'Shift Arrows'], ['Select every cell', 'Mod A'], ['Copy the selection', 'Mod C'], ['Find in the rows shown', 'Mod F'], ['Undo an edit', 'Mod Z'], ['Review and save changes', 'Mod S', 'save-file']]],
  ['Files and connections', [['New connection', 'Mod N', 'new-connection'], ['Open SQL file', 'Mod O', 'open-file'], ['Query data files', 'Mod Shift O', 'query-files']]],
]
export const shortcutOf = (command: MenuCommand): Shortcut | undefined => LIST.flatMap(([, rows]) => rows).find((r) => r[2] === command)?.[1]

export function Keys({ keys }: { keys: Shortcut }): ReactElement {
  const mac = window.bridge.platform === 'darwin'
  const names: Record<string, string> = { Mod: mac ? '⌘' : 'Ctrl', Shift: mac ? '⇧' : 'Shift', Enter: mac ? '↩' : 'Enter' }
  return <span className="keys">{keys.split(' ').map((k, i) => (k === 'to' ? <span key={i} className="muted">to</span> : <kbd key={i}>{names[k] ?? k}</kbd>))}</span>
}

export function ShortcutsDialog({ onClose }: { onClose: () => void }): ReactElement {
  return (
    <Modal title="Keyboard shortcuts" width={720} onClose={onClose}>
      <div className="shortcuts">
        {LIST.map(([title, rows]) => (
          <div key={title}>
            <h3>{title}</h3>
            <dl>{rows.map(([name, keys]) => <div key={name}><dt>{name}</dt><dd><Keys keys={keys} /></dd></div>)}</dl>
          </div>
        ))}
      </div>
    </Modal>
  )
}
