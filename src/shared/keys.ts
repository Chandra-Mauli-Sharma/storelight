import type { MenuCommand } from './api'

/** Keys with spaces between them, always in the order Mod Ctrl Alt Shift. Mod is the Command key on a Mac, and Ctrl elsewhere. */
export type Shortcut = string
/** What someone chose instead. Empty text means that a command has no keys. */
export type CustomKeys = Partial<Record<MenuCommand, Shortcut>>

const DEFAULTS = {
  'go-to': 'Mod K', sidebar: 'Mod B', beside: 'Mod \\', 'own-window': '', 'next-tab': 'Ctrl Tab', 'previous-tab': 'Ctrl Shift Tab', 'close-tab': 'Mod W', 'reopen-tab': 'Mod Shift T', refresh: 'Mod R', shortcuts: 'Mod /',
  'new-query': 'Mod T', run: 'Mod Enter', 'run-all': 'Mod Shift Enter', cancel: 'Mod .', explain: 'Mod E', 'ask-ai': 'Mod I', 'write-query': 'Mod Shift I', format: 'Mod Shift F', rename: '', translate: '', race: '', 'save-query': 'Mod Shift S', 'saved-queries': 'Mod Shift D',
  'save-file': 'Mod S', 'new-connection': 'Mod N', 'open-file': 'Mod O', 'query-files': 'Mod Shift O', 'move-out': '', 'move-in': '', history: '', settings: '', dashboards: '', notebooks: '', schedules: '', plugins: '', phone: '', 'ai-access': '', 'bring-connections': '', 'find-servers': '',
} satisfies Record<MenuCommand, Shortcut>
export const COMMANDS = Object.keys(DEFAULTS) as MenuCommand[]
export const defaultKeys = (command: MenuCommand, mac: boolean): Shortcut =>
  command === 'history' ? (mac ? 'Mod Y' : 'Mod H') : command === 'settings' && mac ? 'Mod ,' : mac ? DEFAULTS[command] : DEFAULTS[command].replace(/^Ctrl\b/, 'Mod')
export const keysOf = (command: MenuCommand, custom: CustomKeys, mac: boolean): Shortcut => custom[command] ?? defaultKeys(command, mac)
export const commandFor = (keys: Shortcut, custom: CustomKeys, mac: boolean): MenuCommand | undefined => COMMANDS.find((c) => keysOf(c, custom, mac) === keys)

const KEY = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|[.,/\\;'`\-=[\]]|Enter|Tab|Space|Backspace|Delete|Home|End|PageUp|PageDown|Up|Down|Left|Right)$/
const PLAIN = /^(?:Mod )?(?:Ctrl )?(?:Alt )?(?:Shift )?(\S+)$/

/** Why these keys cannot be used for a command, or null. */
export function keysProblem(keys: Shortcut, mac: boolean): string | null {
  const key = PLAIN.exec(keys)?.[1]
  if (!key || !KEY.test(key) || (!mac && /\bCtrl\b/.test(keys))) return 'These keys cannot be used.'
  if (!/^(?:Mod|Ctrl)\b/.test(keys) && !/^F\d/.test(key)) return `Hold ${mac ? '⌘ or Ctrl' : 'Ctrl'} as well, or use F1 to F12.`
  // Text fields, the grid, the window and the system need these.
  if (/^Mod (?:[CVXAZYFDQ]|Shift [ZV]|[0-9]|[-=]|Shift =|(?:Shift )?(?:Up|Down|Left|Right|Home|End|Backspace|Delete)|Alt (?:Up|Down))$/.test(keys) && !(mac && keys === 'Mod Y')) return 'These keys already do something else.'
  if (mac ? /^(?:Mod [HM]|Mod Alt H|Mod Tab|Mod Space|Mod Shift [345]|Ctrl (?:Up|Down|Left|Right|Space)|F11)$/.test(keys) : /^(?:Alt F4|Mod Alt Delete|F10|Mod Space)$/.test(keys)) return 'The system uses these keys.'
  return null
}

const CODES: Record<string, string> = {
  Period: '.', Comma: ',', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Enter: 'Enter', NumpadEnter: 'Enter', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
}
interface Pressed { key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }
/** The keys that are held down, or null while only Shift, Alt and the like are. */
export function pressed(e: Pressed, mac: boolean): Shortcut | null {
  if (/^(?:Shift|Control|Alt|AltGraph|Meta|CapsLock|Dead|Unidentified|Process)$/.test(e.key) && !/^(?:Key|Digit)/.test(e.code)) return null
  // The letter counts and not its place, which differs between keyboards. Other alphabets and Option change it, so then its place does.
  const key = /^[a-z]$/i.test(e.key) ? e.key.toUpperCase() : /^(?:Key|Digit)(.)$/.exec(e.code)?.[1] ?? CODES[e.code] ?? (e.code || e.key)
  return [(mac ? e.metaKey : e.ctrlKey) && 'Mod', mac && e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', key].filter(Boolean).join(' ')
}

/** The same as Electron writes it. */
export const accelerator = (keys: Shortcut): string => keys.split(' ').map((k) => (k === 'Mod' ? 'CmdOrCtrl' : k)).join('+')

/** Keeps what can be used, from a file that anyone can change. */
export function parseKeys(raw: unknown, mac: boolean): CustomKeys {
  const out: CustomKeys = {}
  if (typeof raw !== 'object' || raw === null) return out
  for (const command of COMMANDS) {
    const keys = (raw as Record<string, unknown>)[command]
    if (typeof keys !== 'string' || keys === defaultKeys(command, mac) || (keys !== '' && keysProblem(keys, mac))) continue
    out[command] = keys
  }
  return out
}
