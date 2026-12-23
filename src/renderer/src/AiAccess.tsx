import { useState, type ReactElement } from 'react'
import type { AiAccess, AiSettings, AiStatus, ApprovalRequest } from '../../shared/types'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { api } from './request'
import { EngineTile } from './Sidebar'
import { attempt, toast, useApp } from './state'

/** Asks the person to allow a change that an AI tool wants to make. */
export function askApproval(request: ApprovalRequest): void {
  const ended = new AbortController()
  const stop = window.bridge.onApprovalEnded((id) => { if (id === request.id) ended.abort() })
  const production = request.environment === 'production'
  void ask({
    title: `${request.client} wants to change ${request.connectionName}`, confirm: 'Allow once', dismiss: 'Decline', width: 620, danger: true, signal: ended.signal,
    ...(production ? { typeToConfirm: request.connectionName } : {}),
    body: (
      <>
        {production && <p className="risk">{request.connectionName} is marked as production.</p>}
        <p>Its reason: “{request.reason}”</p>
        <code className="block tall">{request.sql}</code>
        {request.dangers.map((d) => <p key={d} className="risk">{d}</p>)}
        <p className="muted">{request.database ? `Runs in ${request.database}. ` : ''}Check the SQL itself, because the reason is written by the AI tool.</p>
      </>
    ),
  }).then((answer) => {
    stop()
    if (!ended.signal.aborted) void api.answerApproval(request.id, answer !== null).catch(() => {})
  })
}

const quote = (part: string): string => (/^[\w./-]+$/.test(part) ? part : `"${part.replace(/(["\\$`])/g, '\\$1')}"`)

export function AiAccessDialog({ status, onChange, onClose }: { status: AiStatus | null; onChange: (s: AiStatus) => void; onClose: () => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const [tool, setTool] = useState<'code' | 'json'>('code')
  const save = async (change: Partial<AiSettings>): Promise<void> => {
    if (!status) return
    // Shown at once, then corrected by what was really saved.
    onChange({ ...status, ...change })
    const next = await attempt(() => api.saveAi({ enabled: status.enabled, access: status.access, ...change }))
    onChange(next ?? status)
  }
  const setAccess = (id: string, value: AiAccess | 'none'): void => {
    const { [id]: _old, ...rest } = status!.access
    void save({ access: value === 'none' ? rest : { ...rest, [id]: value } })
  }
  if (!status) return <Modal title="AI access" onClose={onClose}><p className="empty">Loading</p></Modal>
  const setup = tool === 'code'
    ? `claude mcp add --transport stdio --scope user storelight -- ${[status.command, ...status.args].map(quote).join(' ')}`
    : JSON.stringify({ mcpServers: { storelight: { command: status.command, args: status.args } } }, null, 2)
  return (
    <Modal title="AI access" width={640} onClose={onClose} footer={<><span className="muted">Everything an AI tool runs is kept in History.</span><span className="grow" /><button className="primary" onClick={onClose}>Done</button></>}>
      <label className="switch-row">
        <span><strong>Let AI tools use Storelight</strong><span className="muted">Claude, Cursor and other tools that support MCP can query the connections you share, while this app is open. They never see your passwords.</span></span>
        <input type="checkbox" role="switch" checked={status.enabled} onChange={(e) => void save({ enabled: e.target.checked })} />
      </label>
      {status.error && <p className="outcome" role="alert">{status.error}</p>}
      {status.enabled && (
        <>
          <section>
            <h3>What to share</h3>
            {!profiles.length && <p className="muted">Add a connection first.</p>}
            <div className="share-list">
              {profiles.map((p) => (
                <label key={p.id}>
                  <EngineTile profile={p} size={26} />
                  <span><strong>{p.name}</strong><span className="muted">{p.environment}</span></span>
                  <select aria-label={`Access to ${p.name}`} value={status.access[p.id] ?? 'none'} onChange={(e) => setAccess(p.id, e.target.value as AiAccess | 'none')}>
                    <option value="none">Not shared</option>
                    <option value="read">Read only</option>
                    {!p.readOnly && <option value="approve">Read, and ask me before changes</option>}
                  </select>
                </label>
              ))}
            </div>
            <p className="muted small">Rows that a tool reads are sent to the AI service behind it. Share only what may leave this computer.</p>
          </section>
          <section>
            <h3>Connect a tool {status.clients.length > 0 && <span className="live">{status.clients.join(', ')} connected</span>}</h3>
            {status.temporaryLocation && <p className="outcome" role="alert">Move Storelight to your Applications folder and open it from there first. macOS is running it from a temporary place.</p>}
            <div className="segments" role="tablist">
              <button role="tab" aria-selected={tool === 'code'} onClick={() => setTool('code')}>Claude Code</button>
              <button role="tab" aria-selected={tool === 'json'} onClick={() => setTool('json')}>Claude Desktop, Cursor and others</button>
            </div>
            <p className="muted">{tool === 'code' ? 'Run this once in Terminal.' : 'Add this to the tool’s MCP settings file, then restart the tool. In Claude Desktop it is under Settings, Developer, Edit Config.'}</p>
            <div className="snippet">
              <code className="block">{setup}</code>
              <button className="icon-button" aria-label="Copy setup" onClick={() => { void api.copy(setup); toast('Copied') }}><Icon name="copy" /></button>
            </div>
          </section>
        </>
      )}
    </Modal>
  )
}
