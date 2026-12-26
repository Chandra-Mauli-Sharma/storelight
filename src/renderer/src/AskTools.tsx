import { useEffect, useState, type ReactElement } from 'react'
import { isAddress, type ToolQuestion, type ToolServer, type ToolServerState } from '../../shared/askTools'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { attempt, toast } from './state'

/** Asks before Ask AI uses a tool of another server, because the call can carry data and can change something there. */
export function askTool(q: ToolQuestion): void {
  const ended = new AbortController()
  const stop = window.bridge.onToolQuestionEnded((id) => { if (id === q.id) ended.abort() })
  let always = false
  void ask({
    title: `Ask AI wants to use ${q.tool}`, confirm: 'Allow', dismiss: 'Decline', width: 560, deliberate: true, signal: ended.signal,
    body: (
      <>
        <p>This is a tool of {q.server}. It gets:</p>
        <code className="block tall">{q.input}</code>
        <label className="check"><input type="checkbox" onChange={(e) => { always = e.target.checked }} />Always allow {q.tool}</label>
        <p className="muted small">Check that nothing from your database goes there that should not.</p>
      </>
    ),
  }).then((answer) => {
    stop()
    if (!ended.signal.aborted) void api.answerTool(q.id, answer !== null, answer !== null && always).catch(() => {})
  })
}

const blank = (): ToolServer => ({ id: crypto.randomUUID(), name: '', target: '', on: true, allowed: [] })

export function ToolsDialog({ service, onClose }: { service: string; onClose: () => void }): ReactElement {
  const [all, setAll] = useState<ToolServerState[] | null>(null)
  const [draft, setDraft] = useState<ToolServer | null>(null)
  const [secret, setSecret] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const load = (): void => void attempt(() => api.toolServers()).then((s) => { if (s) setAll(s) })
  useEffect(load, [])
  const edit = (server: ToolServer | null): void => { setDraft(server); setSecret(''); setProblem(null) }
  const save = async (server: ToolServer, typed: string): Promise<void> => {
    setBusy(true)
    setProblem(null)
    try {
      const tools = await api.saveToolServer(server, typed)
      if (server.on) toast(`${server.name.trim()} works, with ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`, 'good')
      edit(null)
    } catch (error) {
      if (draft) setProblem(errorInfo(error).message)
      else toast(errorInfo(error).message, 'bad')
    } finally {
      setBusy(false)
      load()
    }
  }
  const remove = async (s: ToolServer): Promise<void> => {
    if (!(await ask({ title: `Remove ${s.name}?`, body: <p>Ask AI can no longer use it.</p>, confirm: 'Remove', danger: true }))) return
    await attempt(() => api.removeToolServer(s.id))
    load()
  }
  if (draft) {
    const known = all?.find((s) => s.id === draft.id)
    const address = isAddress(draft.target)
    const kept = known?.hasSecret && known.target === draft.target.trim()
    return (
      <Modal title={known ? `Change ${known.name}` : 'Connect an MCP server'} width={540} onClose={() => edit(null)} footer={<><span className="grow" /><button onClick={() => edit(null)}>Cancel</button><button className="primary" disabled={busy} onClick={() => void save(draft, secret)}>{busy ? 'Connecting' : 'Connect'}</button></>}>
        <form className="pin-form" onSubmit={(e) => { e.preventDefault(); if (!busy) void save(draft, secret) }}>
          <label className="field"><span>Name</span><input autoFocus value={draft.name} placeholder="GitHub" onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
          <label className="field"><span>Command or address</span><input spellCheck={false} value={draft.target} placeholder="npx -y some-mcp-server, or https://example.com/mcp" onChange={(e) => setDraft({ ...draft, target: e.target.value })} /></label>
          {address
            ? <label className="field"><span>Token, if it needs one</span><input type="password" autoComplete="off" value={secret} placeholder={kept ? 'Saved. Type to replace it' : ''} onChange={(e) => setSecret(e.target.value)} /></label>
            : <label className="field"><span>Variables, if it needs any</span><textarea rows={2} spellCheck={false} value={secret} placeholder={kept ? 'Saved. Type to replace them' : 'API_KEY=…'} onChange={(e) => setSecret(e.target.value)} /></label>}
          {problem && <p className="outcome" role="alert">{problem}</p>}
          <p className="muted small">{address ? 'Only connect to servers that you trust.' : 'A command runs on this computer with your rights. Only use one that you trust.'} The {address ? 'token' : 'variables'} are kept in the keychain.</p>
          <button type="submit" hidden />
        </form>
      </Modal>
    )
  }
  return (
    <Modal title="Other tools for Ask AI" width={560} onClose={onClose} footer={<><button onClick={() => edit(blank())}><Icon name="plus" />Connect an MCP server</button><span className="grow" /><button onClick={onClose}>Close</button></>}>
      <p className="muted">Ask AI can use other MCP servers next to your database, for example to put an answer into a ticket or a document. It asks you before each use, and what a tool returns is sent to {service}.</p>
      <div className="saved-list tool-servers">
        {all && !all.length && <p className="empty">None yet.</p>}
        {all?.map((s) => (
          <div key={s.id}>
            <button aria-label={`Change ${s.name}`} onClick={() => edit(s)}><strong>{s.name}</strong><code className="plain">{s.target}</code>{s.allowed.length > 0 && <span className="muted small">Without asking: {s.allowed.join(', ')}</span>}</button>
            {s.allowed.length > 0 && <button className="quiet" disabled={busy} onClick={() => void save({ ...s, allowed: [] }, '')}>Ask again</button>}
            <input type="checkbox" role="switch" aria-label={`Use ${s.name}`} checked={s.on} disabled={busy} onChange={(e) => void save({ ...s, on: e.target.checked }, '')} />
            <button className="icon-button" aria-label={`Remove ${s.name}`} title="Remove" onClick={() => void remove(s)}><Icon name="trash" /></button>
          </div>
        ))}
      </div>
    </Modal>
  )
}
