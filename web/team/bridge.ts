import type { Bridge, MenuCommand, Requests } from '../../src/shared/api'
import { extensionOf } from '../../src/shared/export'
import { commandFor, pressed, type CustomKeys } from '../../src/shared/keys'
import type { Outcome, Settings } from '../../src/shared/types'

// Browsers keep these for pages with https, and a small team may start without it.
crypto.randomUUID ??= () => {
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6]! & 15) | 64
  b[8] = (b[8]! & 63) | 128
  const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
const page = crypto.randomUUID()
const mac = /Mac|iPhone|iPad/.test(navigator.platform)
let keys: CustomKeys = {}

function save(name: string, href: string): string {
  const link = document.createElement('a')
  link.href = href
  link.download = name.replace(/[/\\:*?"<>|]/g, '_')
  link.click()
  return link.download
}
function download(name: string, content: string): string {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain' }))
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return save(name, url)
}
/** Without https there is only the old way, which copies what is selected. */
function copyOldWay(text: string, html?: string): void {
  const put = (e: ClipboardEvent): void => {
    e.preventDefault()
    e.stopImmediatePropagation()
    e.clipboardData?.setData('text/plain', text)
    if (html) e.clipboardData?.setData('text/html', html)
  }
  document.addEventListener('copy', put, { capture: true, once: true })
  document.execCommand('copy')
  document.removeEventListener('copy', put, { capture: true })
}

type Here = { [K in keyof Requests]?: (...args: Parameters<Requests[K]>) => Promise<ReturnType<Requests[K]>> | ReturnType<Requests[K]> }
/** What the page does by itself. */
const here: Here = {
  copy: async (text, html) => {
    if (!navigator.clipboard) return copyOldWay(text, html)
    if (html) await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })])
    else await navigator.clipboard.writeText(text)
  },
  copySelection: () => { document.execCommand('copy') },
  copyImage: async (url) => {
    if (!navigator.clipboard) throw new Error('A browser copies pictures only from a page with https. Save it as a file instead.')
    const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (c) => c.charCodeAt(0))
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })])
  },
  saveText: (name, content) => download(name, content),
  saveSql: (_path, name, content) => download(name, content),
  openPage: (to) => { open(`https://github.com/Chandra-Mauli-Sharma/storelight${{ guide: '/blob/main/docs/GUIDE.md', news: '/blob/main/CHANGELOG.md', downloads: '/releases', problem: '/issues' }[to]}`, '_blank', 'noopener') },
}

async function send(name: string, args: unknown[]): Promise<Outcome<unknown>> {
  try {
    const response = await fetch('/api/request', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, args, page }) })
    if (response.status === 401) location.reload()
    return await response.json() as Outcome<unknown>
  } catch { return { ok: false, error: { message: 'The server cannot be reached. Check your network, and try again.', code: 'OFFLINE' } } }
}

const listeners = { menu: new Set<(command: MenuCommand) => void>(), team: new Set<() => void>() }
const on = <T>(set: Set<T>) => (listener: T): (() => void) => { set.add(listener); return () => { set.delete(listener) } }
const never = (): (() => void) => () => {}
const events = new EventSource('/api/events')
const tell = (): void => { for (const listener of listeners.team) listener() }
events.onmessage = tell
addEventListener('team-changed', tell)

export const bridge: Bridge = {
  ready: () => {},
  request: async (name, args) => {
    const own = here[name] as ((...args: unknown[]) => unknown) | undefined
    if (own) { try { return { ok: true, value: await own(...args) } } catch (error) { return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } } } }
    const outcome = await send(name, args)
    if (!outcome.ok) return outcome
    if (name === 'getSettings') keys = (outcome.value as Settings).keys
    if (name === 'saveSettings') keys = (args[0] as Settings).keys
    if (name === 'export') {
      const done = outcome.value as NonNullable<ReturnType<Requests['export']>>
      const { suggestedName, format } = args[2] as Parameters<Requests['export']>[2]
      return { ok: true, value: { ...done, path: save(`${suggestedName}.${extensionOf(format)}`, `/api/file/${done.path}`) } }
    }
    return outcome
  },
  onTeam: on(listeners.team),
  leaveTeam: () => { void fetch('/api/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).finally(() => location.reload()) },
  onMenu: on(listeners.menu),
  onExportProgress: never, onApproval: never, onApprovalEnded: never, onOpenQuery: never, onOpenDashboard: never, onOpenNotebook: never, onToolQuestion: never, onToolQuestionEnded: never,
  onPhoneChanged: () => () => {}, onOpenSchedules: never, onSchedulesChanged: never, onAiChanged: never, onAssistantText: never, onLive: never,
  platform: mac ? 'darwin' : /Win/.test(navigator.platform) ? 'win32' : 'linux',
}

// In the app, the menu of the system listens to these.
addEventListener('keydown', (e) => {
  const held = pressed(e, mac)
  const command = held && commandFor(held, keys, mac)
  if (!command) return
  e.preventDefault()
  for (const listener of listeners.menu) listener(command)
})
