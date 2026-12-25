import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { chosen, countText, countUp, outcomeOf, reportMarkdown, reportTable, withoutValues, type ReportWhat } from '../../shared/aiReport'
import type { HistoryEntry } from '../../shared/types'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api } from './request'
import { attempt, toast, useApp } from './state'

const DAY = 24 * 60 * 60_000
const TIMES = { today: 'Today', week: 'Last 7 days', month: 'Last 30 days', all: 'Everything that is kept' }
const WHATS: Record<ReportWhat, string> = { all: 'Everything', changes: 'Changes that were made', stopped: 'What was declined, refused or failed' }
const SHOWN = 200

/** What AI tools did, to look through and to hand on. */
export function AiReport({ onClose }: { onClose: () => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const [all, setAll] = useState<HistoryEntry[] | null>(null)
  const [time, setTime] = useState<keyof typeof TIMES>('week')
  const [connection, setConnection] = useState('')
  const [what, setWhat] = useState<ReportWhat>('all')
  const [values, setValues] = useState(false)
  useEffect(() => { void attempt(() => api.aiLog()).then((l) => setAll(l ?? [])) }, [])
  const engineOf = useMemo(() => { const known = new Map(profiles.map((p) => [p.id, p.engine])); return (id: string) => known.get(id) }, [profiles])
  const entries = useMemo(() => {
    const from = time === 'all' ? 0 : time === 'today' ? new Date().setHours(0, 0, 0, 0) : Date.now() - (time === 'week' ? 7 : 30) * DAY
    return chosen(all ?? [], { from, connection, what, values }, engineOf)
  }, [all, time, connection, what, values, engineOf])
  // A connection that was removed since then is still in the list.
  const connections = useMemo(() => [...new Map((all ?? []).map((h) => [h.connectionId, h.connectionName]))], [all])
  const name = connections.find(([id]) => id === connection)?.[1]
  const title = `What AI tools did${name ? ` on ${name}` : ''}, ${time === 'all' ? 'until' : TIMES[time].toLowerCase() + ', up to'} ${new Date().toLocaleDateString()}`
  const markdown = (): string => reportMarkdown(entries, values, engineOf, title)
  const saveSheet = async (): Promise<void> => {
    const { columns, rows } = reportTable(entries, values, engineOf)
    if (await attempt(() => api.saveSheet('ai-activity', columns, rows))) toast('Saved the report', 'good')
  }
  const saveText = async (): Promise<void> => { if (await attempt(() => api.saveText('ai-activity.md', markdown()))) toast('Saved the report', 'good') }
  const none = !entries.length
  return (
    <Modal title="Report of AI activity" width={980} onClose={onClose} footer={<>
      <button disabled={none} onClick={() => { void api.copy(markdown()); toast('Copied as Markdown') }}>Copy</button>
      <button disabled={none} onClick={() => void saveText()}>Save as Markdown</button>
      <button className="primary" disabled={none} onClick={() => void saveSheet()}><Icon name="download" />Save as Excel</button>
    </>}>
      <div className="report-choice">
        <label className="field"><span>Time</span><select value={time} onChange={(e) => setTime(e.target.value as keyof typeof TIMES)}>{Object.entries(TIMES).map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select></label>
        <label className="field"><span>Connection</span><select value={connection} onChange={(e) => setConnection(e.target.value)}><option value="">All connections</option>{connections.map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select></label>
        <label className="field"><span>Show</span><select value={what} onChange={(e) => setWhat(e.target.value as ReportWhat)}>{Object.entries(WHATS).map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select></label>
      </div>
      <label className="check"><input type="checkbox" checked={values} onChange={(e) => setValues(e.target.checked)} />Include the values in statements, the reasons that AI tools gave, and error messages</label>
      {!all ? <p className="muted">Loading</p> : none ? <p className="muted">Nothing in this time.</p> : <>
        <p role="status"><strong>{countText(countUp(entries, engineOf))}</strong></p>
        <div className="report-rows"><table>
          <thead><tr><th>Time</th><th>AI tool</th><th>Connection</th><th>Outcome</th><th className="num">Rows</th><th>Statement</th></tr></thead>
          <tbody>{entries.slice(0, SHOWN).map((h) => {
            const sql = values ? h.sql : withoutValues(h.sql, engineOf(h.connectionId))
            return <tr key={h.id} data-bad={h.ok ? undefined : ''}><td>{new Date(h.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</td><td>{h.source}</td><td>{h.connectionName}</td><td title={values ? h.error : undefined}>{outcomeOf(h)}</td><td className="num">{h.rows ?? ''}</td><td title={sql.slice(0, 1500)}><code>{sql.replace(/\s+/g, ' ').slice(0, 300)}</code></td></tr>
          })}</tbody>
        </table></div>
        {entries.length > SHOWN && <p className="muted">The first {SHOWN} of {entries.length.toLocaleString()}. All of them are in the report.</p>}
      </>}
    </Modal>
  )
}
