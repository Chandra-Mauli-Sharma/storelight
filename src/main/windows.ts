/** The main window, and the ones that hold tabs a person moved out of it. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { BrowserWindow, dialog, screen, type BrowserWindowConstructorOptions, type WebContents } from 'electron'
import type { WindowStart } from '../shared/api'
import type { SavedTab, ServerInfo } from '../shared/types'
import { log } from './log'

interface Extra {
  window: BrowserWindow
  start: WindowStart
  /** Its tabs as the page knows them, so that they can go to another window. */
  tabs: unknown[]
  saved: SavedTab[]
  edits: number
  /** Connections with work that would be lost. */
  busy: string[]
}
const MOST_WINDOWS = 20

export class Windows {
  main: BrowserWindow | null = null
  private readonly extras = new Map<number, Extra>()
  private readonly calling = new AsyncLocalStorage<WebContents>()
  private mainEdits = 0
  private mainBusy: string[] = []
  private leaving = false

  constructor(
    private readonly options: () => BrowserWindowConstructorOptions,
    private readonly url: string,
    /** Ends what a tab holds open on its server. */
    private readonly endTab: (connection: string, tab: string) => Promise<unknown>,
    /** Forgets tabs that were closed for good. */
    private readonly forget: (tabs: string[]) => void,
  ) {}

  /** Runs a request of a page, so that a dialog it opens belongs to that window. */
  from<T>(sender: WebContents, work: () => T): T { return this.calling.run(sender, work) }
  private get caller(): Extra | undefined { const at = this.calling.getStore(); return at && this.extras.get(at.id) }
  /** The window that asked, or the main one. */
  current(): BrowserWindow { return this.caller?.window ?? this.main! }
  /** The one in front, for the menu. */
  front(): BrowserWindow | null {
    const focused = BrowserWindow.getFocusedWindow()
    return focused && this.extras.has(focused.webContents.id) ? focused : this.main
  }

  tell(channel: string, value: unknown, except?: WebContents): void {
    for (const w of [this.main, ...[...this.extras.values()].map((e) => e.window)]) if (w && !w.isDestroyed() && w.webContents !== except) w.webContents.send(channel, value)
  }
  tellOthers(value: unknown): void { this.tell('elsewhere', value, this.calling.getStore()) }

  open(tabs: unknown[], connected: Record<string, ServerInfo>): void {
    if (!Array.isArray(tabs) || !tabs.length) throw new Error('Expected tabs')
    if (this.extras.size >= MOST_WINDOWS) throw new Error('There are many windows open already. Close one first.')
    const beside = this.current().getBounds()
    const area = screen.getDisplayMatching(beside).workArea
    const width = Math.min(1100, area.width)
    const height = Math.min(760, area.height)
    const within = (at: number, from: number, room: number): number => Math.max(from, Math.min(at, from + room))
    const window = new BrowserWindow({ ...this.options(), width, height, x: within(beside.x + 60, area.x, area.width - width), y: within(beside.y + 60, area.y, area.height - height) })
    const { id } = window.webContents
    const extra: Extra = { window, start: { tabs, connected }, tabs, saved: [], edits: 0, busy: [] }
    this.extras.set(id, extra)
    window.on('close', (event) => { if (!this.leaving && !this.giveBack(extra)) event.preventDefault() })
    window.on('closed', () => {
      this.extras.delete(id)
      if (!this.leaving && !extra.tabs.length) this.forget(extra.saved.map((t) => t.id))
    })
    window.webContents.on('render-process-gone', (_event, details) => {
      log('error', `The interface of a window stopped: ${details.reason}`)
      if (details.reason !== 'clean-exit' && !window.isDestroyed()) window.reload()
    })
    window.loadURL(this.url).catch((error: Error) => log('error', `A window did not load: ${error.message}`))
  }

  /** Its page has something to show. */
  ready(sender: WebContents): void { this.extras.get(sender.id)?.window.show() }

  /** The tabs of a window that closes go to the main one, so that no query is lost. False when the person keeps it open. */
  private giveBack(extra: Extra): boolean {
    const lost = [extra.edits ? `${extra.edits} unsaved ${extra.edits === 1 ? 'change' : 'changes'}` : '', extra.busy.length && !extra.edits ? 'an open transaction or a running query' : ''].filter(Boolean).join(' and ')
    if (lost && dialog.showMessageBoxSync(extra.window, {
      type: 'warning', message: `This window has ${lost}.`, detail: 'It will be lost if you close the window now. The tabs go back to the main window.',
      buttons: ['Keep working', 'Close and lose it'], defaultId: 0, cancelId: 0,
    }) !== 1) return false
    const { tabs, busy } = extra
    if (tabs.length) {
      const ended = busy.length ? (tabs as { id: string; connectionId: string | null }[]).filter((t) => t.connectionId && busy.includes(t.connectionId)).map((t) => this.endTab(t.connectionId!, t.id).catch(() => {})) : []
      void Promise.all(ended).then(() => { if (!this.leaving) this.main?.webContents.send('tabs-back', tabs) })
    }
    return true
  }

  start(): WindowStart | null {
    const extra = this.caller
    return extra ? { ...extra.start, tabs: extra.tabs } : null
  }
  keep(tabs: unknown[], busy: string[]): void {
    const extra = this.caller
    if (!extra) { this.mainBusy = busy; return }
    Object.assign(extra, { tabs, busy })
    if (!tabs.length) extra.window.close()
  }
  busyElsewhere(connection: string): boolean {
    const extra = this.caller
    return (extra !== undefined && this.mainBusy.includes(connection)) || [...this.extras.values()].some((e) => e !== extra && e.busy.includes(connection))
  }
  /** The tabs to keep in the file, given those of the window that asks. After a start, they are all in the main window. */
  saved(tabs: SavedTab[], before: SavedTab[]): SavedTab[] {
    const extra = this.caller
    const old = new Set([...this.extras.values()].flatMap((e) => e.saved.map((t) => t.id)))
    if (extra) extra.saved = tabs.map(({ active: _active, beside: _beside, ...t }) => t)
    const main = extra ? before.filter((t) => !old.has(t.id)) : tabs
    const own = new Set(main.map((t) => t.id))
    return [...main, ...[...this.extras.values()].flatMap((e) => e.saved).filter((t) => !own.has(t.id))]
  }
  /** Notes the unsaved changes of the window that asks, and gives those of all. */
  edits(count: number): number {
    const extra = this.caller
    if (extra) extra.edits = count
    else this.mainEdits = count
    return this.mainEdits + [...this.extras.values()].reduce((sum, e) => sum + e.edits, 0)
  }

  /** The app ends with its main window. */
  closeAll(): void {
    this.leaving = true
    for (const e of this.extras.values()) if (!e.window.isDestroyed()) e.window.destroy()
  }
}
