import { useEffect, useState, type ReactElement } from 'react'
import type { MenuCommand } from '../../shared/api'
import { commandFor, defaultKeys, keysOf, keysProblem, pressed, type CustomKeys, type Shortcut } from '../../shared/keys'
import { Modal } from './dialogs'
import { api } from './request'
import { attempt, getState, setState, useApp } from './state'

export type { Shortcut }
const mac = window.bridge.platform === 'darwin'

/** Something to do with the keys that are always the same, or with a command that can get other ones. */
const LIST: [string, [string, { keys: Shortcut } | MenuCommand][]][] = [
  ['Find your way', [
    ['Search tables, connections and actions', 'go-to'], ['Show or hide the sidebar', 'sidebar'], ['Open the table under the pointer in a query', { keys: 'Mod click' }], ['Two tabs side by side, or one', 'beside'], ['Move the tab to a new window', 'own-window'], ['Next tab', 'next-tab'], ['Previous tab', 'previous-tab'], ['A tab by its place', { keys: 'Mod 1 to 9' }],
    ['Go through the sidebar', { keys: 'Arrows' }], ['Close tab', 'close-tab'], ['Reopen closed tab', 'reopen-tab'], ['Refresh', 'refresh'], ['Keyboard shortcuts', 'shortcuts'], ['Settings', 'settings'],
  ]],
  ['Queries', [
    ['New query', 'new-query'], ['Run the statement at the cursor', 'run'], ['Run all', 'run-all'], ['Stop', 'cancel'], ['Explain', 'explain'], ['Ask AI', 'ask-ai'], ['Write the query that a comment asks for', 'write-query'],
    ['Format SQL', 'format'], ['Rename a short name everywhere in the query', { keys: 'F2' }], ['Fold and unfold a part in brackets', { keys: mac ? 'Mod Alt [' : 'Mod Shift [' }], ['Translate to another database', 'translate'], ['Speed test of two queries', 'race'], ['Save query', 'save-query'], ['Select the same word again, to change both', { keys: 'Mod D' }], ['A cursor on the line above or below', { keys: 'Mod Alt Arrows' }], ['Select a block of text', { keys: 'Alt drag' }],
  ]],
  ['Rows', [['Edit a cell', { keys: 'Enter' }], ['Select more cells', { keys: 'Shift Arrows' }], ['Select every cell', { keys: 'Mod A' }], ['Go to a column by its name', { keys: 'Mod L' }], ['Copy the selection', { keys: 'Mod C' }], ['Copy it with column names', { keys: 'Mod Shift C' }], ['Find in the rows shown', { keys: 'Mod F' }], ['Undo an edit', { keys: 'Mod Z' }], ['Review and save changes', 'save-file']]],
  ['Open', [['Saved queries', 'saved-queries'], ['History', 'history'], ['Dashboards', 'dashboards'], ['Notebooks', 'notebooks'], ['Schedules', 'schedules'], ['Plugins', 'plugins'], ['Your phone', 'phone'], ['MCP for AI tools', 'ai-access'], ['SQL file', 'open-file'], ['Query data files', 'query-files'], ['New connection', 'new-connection'], ['Find databases on this computer', 'find-servers'], ['Bring over connections', 'bring-connections'], ['Take everything to another computer', 'move-out'], ['Bring in from another computer', 'move-in']]],
]
const nameOf = (command: MenuCommand): string => LIST.flatMap(([, rows]) => rows).find((r) => r[1] === command)?.[0] ?? command
export const shortcutOf = (command: MenuCommand, custom: CustomKeys = getState().settings.keys): Shortcut | undefined => keysOf(command, custom, mac) || undefined

const NAMES: Record<string, string> = mac
  ? { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃', Enter: '↩', Backspace: '⌫', Up: '↑', Down: '↓', Left: '←', Right: '→' }
  : { Mod: 'Ctrl', Up: '↑', Down: '↓', Left: '←', Right: '→' }
/** For a title, where nothing can be drawn. Empty when the command has no keys. */
export const keysText = (command: MenuCommand): string => (shortcutOf(command) ?? '').split(' ').map((k) => NAMES[k] ?? k).join(mac ? '' : ' ')
export const titled = (text: string, command: MenuCommand): string => (shortcutOf(command) ? `${text} (${keysText(command)})` : text)

export function Keys({ keys }: { keys: Shortcut }): ReactElement {
  return <span className="keys">{keys.split(' ').map((k, i) => (k === 'to' ? <span key={i} className="muted">to</span> : <kbd key={i}>{NAMES[k] ?? k}</kbd>))}</span>
}
/** The keys of a command as they are now, with what they do. Nothing when it has none. */
export function KeysFor({ command, children }: { command: MenuCommand; children?: string }): ReactElement | null {
  const keys = shortcutOf(command, useApp((s) => s.settings.keys))
  return keys ? <span><Keys keys={keys} /> {children}</span> : null
}

export function ShortcutsDialog({ onClose }: { onClose: () => void }): ReactElement {
  const custom = useApp((s) => s.settings.keys)
  /** The command that waits for its new keys. */
  const [waiting, setWaiting] = useState<MenuCommand | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const save = async (keys: CustomKeys): Promise<void> => {
    const settings = { ...getState().settings, keys: Object.fromEntries(Object.entries(keys).filter(([c, k]) => k !== defaultKeys(c as MenuCommand, mac))) }
    if (await attempt(async () => { await api.saveSettings(settings); return true })) setState({ settings })
  }
  const stop = (): void => { setWaiting(null); setNote(null) }
  useEffect(() => {
    if (!waiting) return
    const listen = (e: KeyboardEvent): void => {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (e.key === 'Escape') return stop()
      if (/^(?:Backspace|Delete)$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) { stop(); return void save({ ...custom, [waiting]: '' }) }
      const keys = pressed(e, mac)
      if (!keys) return
      const problem = keysProblem(keys, mac)
      // The keys that a command starts with can always be given back to it.
      if (problem && keys !== defaultKeys(waiting, mac)) return setNote(problem)
      const taken = commandFor(keys, custom, mac)
      stop()
      void save({ ...custom, ...(taken && taken !== waiting ? { [taken]: '' } : {}), [waiting]: keys })
      if (taken && taken !== waiting) setNote(`“${nameOf(taken)}” had these keys and has none now.`)
    }
    window.addEventListener('keydown', listen, true)
    return () => window.removeEventListener('keydown', listen, true)
  }, [waiting, custom])
  return (
    <Modal title="Keyboard shortcuts" width={760} onClose={onClose} footer={<>{Object.keys(custom).length > 0 && <button onClick={() => { stop(); void save({}) }}>Reset all</button>}<button className="primary" onClick={onClose}>Done</button></>}>
      <p className="muted" role="status">{note ?? (waiting ? 'Press the new keys. Esc leaves them as they are, and Backspace takes them away.' : 'Click the keys of a command to change them.')}</p>
      <div className="shortcuts">
        {LIST.map(([title, rows]) => (
          <div key={title}>
            <h3>{title}</h3>
            <dl>{rows.map(([name, what]) => {
              if (typeof what !== 'string') return <div key={name}><dt>{name}</dt><dd><Keys keys={what.keys} /></dd></div>
              const keys = keysOf(what, custom, mac)
              return (
                <div key={name}><dt>{name}</dt><dd>
                  <button className="quiet" aria-label={`Change the keys of ${name}`} aria-pressed={waiting === what} data-changed={custom[what] === undefined ? undefined : ''} onClick={() => { setNote(null); setWaiting(waiting === what ? null : what) }} onBlur={() => { if (waiting === what) stop() }}>
                    {waiting === what ? <span className="muted">Press keys</span> : keys ? <Keys keys={keys} /> : <span className="muted">None</span>}
                  </button>
                </dd></div>
              )
            })}</dl>
          </div>
        ))}
      </div>
    </Modal>
  )
}
