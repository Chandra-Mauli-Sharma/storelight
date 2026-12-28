import { useRef, useState, type ReactElement } from 'react'
import { EXAMPLE, KINDS, readAnswer, type Plugin, type PluginAnswer, type PluginKind } from '../../shared/plugins'
import type { Cell, Engine, ResultColumn } from '../../shared/types'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { ContextMenu, heightOf } from './menu'
import { api, errorInfo } from './request'
import { attempt, getState, setState, toast, useApp } from './state'

const PAGE = `${import.meta.env.BASE_URL}plugin.html`

/** The rows that a plugin is handed. Large values come in full where that is possible. */
export interface PluginRows { columns: ResultColumn[]; rows: Cell[][]; engine: Engine; table: { schema: string; name: string } | null }
export interface PluginTool { plugin: Plugin; at: number; name: string }

export async function loadPlugins(): Promise<void> { setState({ plugins: await api.plugins() }) }
export const toolsOf = (plugins: Plugin[], kind: PluginKind): PluginTool[] => plugins.filter((p) => p.on).flatMap((plugin) => plugin.adds.flatMap((a, at) => (a.kind === kind ? [{ plugin, at, name: a.name }] : [])))

const makeFrame = (): HTMLIFrameElement => {
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.src = PAGE
  return frame
}
/** A page that nobody sees, where the code of plugins runs. It is made when the first one is used. */
let runner: Promise<Window> | null = null
const theRunner = (): Promise<Window> => (runner ??= new Promise((done) => {
  const frame = makeFrame()
  frame.hidden = true
  frame.onload = () => done(frame.contentWindow!)
  document.body.append(frame)
}))
async function handOver(message: object): Promise<PluginAnswer> {
  const page = await theRunner()
  return new Promise((done) => {
    const { port1, port2 } = new MessageChannel()
    // The page stops a plugin that takes too long. This is for when the page itself does not answer.
    const limit = setTimeout(() => done({ error: 'It did not answer.' }), 15_000)
    port1.onmessage = ({ data }) => { clearTimeout(limit); port1.close(); done(readAnswer(data)) }
    page.postMessage(message, '*', [port2])
  })
}
const reason = (a: { error: string; line?: number }): string => `${a.error}${a.line ? ` (line ${a.line})` : ''}`

export async function runTool({ plugin, at, name }: PluginTool, input: object): Promise<string> {
  const answer = await handOver({ source: plugin.source, at, input })
  if ('text' in answer) return answer.text
  throw new Error(`${name} did not work. ${'error' in answer ? reason(answer) : 'It gave back nothing.'}`)
}
/** What a plugin gets of the rows. A shortened value is given as far as it goes. */
export const inputOf = ({ columns, rows, engine, table }: PluginRows): object => ({
  columns: columns.map(({ name, type, kind }) => ({ name, type, kind })), engine, table,
  rows: rows.map((r) => r.map((c) => (c === null || typeof c === 'string' ? c : c.preview))),
})

/** Runs the code once to see what it adds, and keeps it. */
async function keep(before: Pick<Plugin, 'id' | 'name' | 'on'>, source: string): Promise<Plugin> {
  const found = await handOver({ source })
  if ('error' in found) throw new Error(reason(found))
  if (!('adds' in found) || !found.adds.length) throw new Error('This adds nothing. It needs storelight.copyAs, storelight.show or storelight.editor.')
  const plugin: Plugin = { id: before.id, on: before.on, source, name: found.about.name || before.name, description: found.about.description, adds: found.adds }
  await api.savePlugin(plugin)
  await loadPlugins()
  return plugin
}

export function PluginsDialog({ onClose }: { onClose: () => void }): ReactElement {
  const plugins = useApp((s) => s.plugins)
  const [editing, setEditing] = useState<{ plugin: Pick<Plugin, 'id' | 'name' | 'on'>; source: string; isNew: boolean } | null>(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const fresh = (name: string, source: string): void => { setProblem(''); setEditing({ plugin: { id: crypto.randomUUID(), name, on: true }, source, isNew: true }) }
  const open = async (picked: File | undefined): Promise<void> => {
    if (!picked) return
    if (picked.size > 500_000) return toast('A plugin can have up to 500 KB of code.', 'bad')
    fresh(picked.name.replace(/\.\w+$/, ''), await picked.text())
  }
  const save = async (): Promise<void> => {
    if (!editing) return
    setBusy(true)
    try {
      const saved = await keep(editing.plugin, editing.source)
      toast(editing.isNew ? `Added ${saved.name}` : `Saved ${saved.name}`, 'good')
      setEditing(null)
    } catch (e) { setProblem(errorInfo(e).message) }
    setBusy(false)
  }
  const remove = async (p: Plugin): Promise<void> => {
    if (await ask({ title: `Remove ${p.name}?`, confirm: 'Remove', danger: true, body: <p>Its code is removed from here too.</p> })) await attempt(async () => { await api.removePlugin(p.id); await loadPlugins() })
  }
  if (editing) return (
    <Modal title={editing.isNew ? 'Add a plugin' : `Edit ${editing.plugin.name}`} width={760} onClose={() => setEditing(null)} footer={<>
      <span className="grow" /><button onClick={() => setEditing(null)}>Cancel</button>
      <button className="primary" disabled={busy || !editing.source.trim()} onClick={() => void save()}>{editing.isNew ? 'Add' : 'Save'}</button>
    </>}>
      <p className="muted plugin-note">A plugin cannot reach the network, your files, your passwords or your databases. It gets the rows or the query you use it on, and gives back text.</p>
      <textarea className="plugin-code" aria-label="Code of the plugin" spellCheck={false} value={editing.source} onChange={(e) => { setProblem(''); setEditing({ ...editing, source: e.target.value }) }} />
      {problem && <p className="outcome" role="alert">{problem}</p>}
    </Modal>
  )
  return (
    <Modal title="Plugins" width={640} onClose={onClose} footer={<>
      <button onClick={() => fresh('My plugin', EXAMPLE)}>Write one…</button><span className="grow" />
      <button className="primary" onClick={() => file.current?.click()}>Add from a file…</button>
      <input ref={file} type="file" accept=".js,.mjs,.txt,text/javascript" hidden aria-label="File of a plugin" onChange={(e) => { void open(e.target.files?.[0]); e.target.value = '' }} />
    </>}>
      <p className="muted plugin-note">Small pieces of JavaScript that add ways to copy rows, look at them, or change a query. They run apart from everything else, without the network, your files or your databases.</p>
      {plugins.length > 0 && <ul className="plugin-list">
        {plugins.map((p) => (
          <li key={p.id} aria-label={p.name} data-off={p.on ? undefined : ''}>
            <div><strong>{p.name}</strong>{p.description && <span>{p.description}</span>}<span className="muted small">{p.adds.map((a) => `${KINDS[a.kind]}: ${a.name}`).join(', ')}</span></div>
            <label className="check"><input type="checkbox" checked={p.on} onChange={(e) => { const on = e.target.checked; void attempt(async () => { await api.savePlugin({ ...p, on }); await loadPlugins() }) }} />On</label>
            <button className="icon-button" aria-label={`Edit ${p.name}`} title="Edit" onClick={() => { setProblem(''); setEditing({ plugin: p, source: p.source, isNew: false }) }}><Icon name="edit" /></button>
            <button className="icon-button" aria-label={`Remove ${p.name}`} title="Remove" onClick={() => void remove(p)}><Icon name="trash" /></button>
          </li>
        ))}
      </ul>}
    </Modal>
  )
}

/** What a plugin made of the rows, on a page without scripts and without the network. */
export function PluginView({ name, html, onClose }: { name: string; html: string; onClose: () => void }): ReactElement {
  const frame = useRef<HTMLIFrameElement>(null)
  const theme = useApp((s) => s.settings.theme)
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  return (
    <Modal title={name} width={960} onClose={onClose}>
      <iframe ref={frame} className="plugin-view" title={name} sandbox="allow-scripts" src={PAGE} onLoad={() => frame.current?.contentWindow?.postMessage({ html, dark }, '*', [new MessageChannel().port2])} />
    </Modal>
  )
}

/** The plugins of one kind, behind one button. Nothing when there are none. */
export function PluginMenu({ kind, title, disabled, above, onPick }: { kind: PluginKind; title: string; disabled?: boolean | undefined; above?: boolean; onPick: (tool: PluginTool) => Promise<void> }): ReactElement | null {
  const tools = toolsOf(useApp((s) => s.plugins), kind)
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const [busy, setBusy] = useState(false)
  if (!tools.length) return null
  const items = tools.map((t) => ({ label: t.name, run: () => { setBusy(true); void attempt(() => onPick(t)).finally(() => setBusy(false)) } }))
  return <>
    <button className={above ? 'quiet' : 'icon-button'} aria-label="Plugins" aria-haspopup="menu" title={title} disabled={disabled || busy} onClick={(e) => { const box = e.currentTarget.getBoundingClientRect(); setAt({ x: box.left, y: above ? box.top - heightOf(items) : box.bottom + 4 }) }}>{busy ? <span className="spinner" /> : <Icon name="plugin" />}{above && 'Plugins'}</button>
    {at && <ContextMenu x={at.x} y={at.y} close={() => setAt(null)} items={items} />}
  </>
}
export const copyTools = (): PluginTool[] => toolsOf(getState().plugins, 'copyAs')
