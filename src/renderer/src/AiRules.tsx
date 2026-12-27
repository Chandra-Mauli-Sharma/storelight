import { useState, type ReactElement } from 'react'
import { EVERY_OTHER, nameOfTool, newRule, ruleText } from '../../shared/aiRules'
import { readNames } from '../../shared/privacy'
import type { AiRule, ProfileSummary } from '../../shared/types'
import { Modal } from './dialogs'
import { Icon } from './icons'

const COUNTS = [1, 10, 100, 1000, 10_000]
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/** What each AI tool may see and change, and when. */
export function AiRulesDialog({ rules: saved, tools, connections, onSave, onClose }: { rules: AiRule[]; tools: string[]; connections: ProfileSummary[]; onSave: (rules: AiRule[]) => void; onClose: () => void }): ReactElement {
  const [rules, setRules] = useState(saved)
  const [editing, setEditing] = useState<{ rule: AiRule; at: number } | null>(null)
  const nameOf = (id: string): string | undefined => connections.find((c) => c.id === id)?.name
  if (editing) {
    return (
      <RuleForm rule={editing.rule} fresh={editing.at < 0} tools={tools.filter((t) => !rules.some((r) => same(r.tool, t)))} taken={rules.filter((_, i) => i !== editing.at).map((r) => r.tool)} connections={connections} onClose={() => setEditing(null)}
        onDone={(rule) => { setRules(editing.at < 0 ? [...rules, rule] : rules.map((r, i) => (i === editing.at ? rule : r))); setEditing(null) }} />
    )
  }
  return (
    <Modal title="Rules for each AI tool" width={560} onClose={onClose} footer={<><button onClick={() => setEditing({ rule: newRule(rules.length || tools.length ? '' : EVERY_OTHER), at: -1 })}>Add a rule</button><span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => onSave(rules)}>Save</button></>}>
      <p className="muted">A rule makes one tool stricter than what you share with all of them. It never allows more.</p>
      {rules.length > 0 && (
        <ul className="ai-rules">
          {rules.toSorted((a, b) => Number(a.tool === EVERY_OTHER) - Number(b.tool === EVERY_OTHER)).map((r) => (
            <li key={r.tool} aria-label={nameOfTool(r.tool)}>
              <span className="grow"><strong>{nameOfTool(r.tool)}</strong><span className="muted">{ruleText(r, nameOf)}</span></span>
              <button onClick={() => setEditing({ rule: r, at: rules.indexOf(r) })}>Change</button>
              <button className="icon-button" aria-label={`Remove the rule for ${nameOfTool(r.tool)}`} onClick={() => setRules(rules.filter((x) => x !== r))}><Icon name="close" /></button>
            </li>
          ))}
        </ul>
      )}
      <p className="muted small">An AI tool says its own name, so a rule keeps an honest tool in bounds. To keep out a tool that you do not know, add a rule for every other tool.</p>
    </Modal>
  )
}

function RuleForm({ rule, fresh, tools, taken, connections, onDone, onClose }: { rule: AiRule; fresh: boolean; tools: string[]; taken: string[]; connections: ProfileSummary[]; onDone: (rule: AiRule) => void; onClose: () => void }): ReactElement {
  const [r, setR] = useState(rule)
  const [columns, setColumns] = useState(rule.hidden.columns.join('\n'))
  const [tables, setTables] = useState(rule.hidden.tables.join('\n'))
  const [other, setOther] = useState(false)
  /** Without a value, the rule says nothing about it. */
  const put = (change: { [K in keyof AiRule]?: AiRule[K] | undefined }): void => setR(Object.fromEntries(Object.entries({ ...r, ...change }).filter(([, v]) => v !== undefined)) as unknown as AiRule)
  const choices = [...tools, ...(taken.includes(EVERY_OTHER) ? [] : [EVERY_OTHER])]
  const problem = !r.tool.trim() ? 'Choose a tool' : taken.some((t) => same(t, r.tool)) ? 'This tool has a rule already' : r.from && r.from === r.until ? 'Choose two different times' : ''
  const done = (): void => onDone({ ...r, tool: r.tool.trim(), hidden: { tables: readNames(tables), columns: readNames(columns), ...(r.hidden.cover ? { cover: true } : {}) } })
  const sees = (id: string): boolean => r.connections?.includes(id) ?? true
  const list = (value: number | undefined): number[] => [...new Set([...COUNTS, ...(value === undefined ? [] : [value])])].toSorted((a, b) => a - b)
  return (
    <Modal title={fresh ? 'New rule' : `Rule for ${nameOfTool(rule.tool)}`} width={560} onClose={onClose} footer={<><span className="muted small">{problem}</span><span className="grow" /><button onClick={onClose}>Back</button><button className="primary" disabled={problem !== ''} onClick={done}>Done</button></>}>
      {fresh && (
        <label className="field"><span>AI tool</span>
          <select value={other ? 'other' : r.tool} onChange={(e) => { const own = e.target.value === 'other'; setOther(own); put({ tool: own ? '' : e.target.value }) }}>
            <option value="" disabled>Choose a tool</option>
            {choices.map((t) => <option key={t} value={t}>{nameOfTool(t)}</option>)}
            <option value="other">Type its name</option>
          </select>
        </label>
      )}
      {other && <label className="field"><span>Name of the tool, as the MCP page shows it</span><input value={r.tool} placeholder="claude-code" spellCheck={false} onChange={(e) => put({ tool: e.target.value })} /></label>}
      <label className="check"><input type="checkbox" checked={r.blocked === true} onChange={(e) => put({ blocked: e.target.checked || undefined })} />Keep it out of Storelight</label>
      {!r.blocked && (
        <>
          {connections.length > 1 && (
            <fieldset className="mcp-tools"><legend>It sees</legend>
              {connections.map((c) => <label key={c.id} className="check"><input type="checkbox" checked={sees(c.id)} onChange={(e) => { const next = connections.filter((x) => (x.id === c.id ? e.target.checked : sees(x.id))).map((x) => x.id); put({ connections: next.length === connections.length ? undefined : next }) }} />{c.name}</label>)}
            </fieldset>
          )}
          <div className="form-row">
            <label className="field"><span>Changes</span>
              <select value={r.readOnly ? 'none' : r.changes ?? ''} onChange={(e) => put(e.target.value === 'none' ? { readOnly: true, changes: undefined } : { readOnly: undefined, changes: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">As for every tool</option>
                <option value="none">None, it only reads</option>
                {list(r.changes).map((n) => <option key={n} value={n}>Up to {n.toLocaleString('en-US')} {n === 1 ? 'row' : 'rows'} at once, if you allow it</option>)}
              </select>
            </label>
            <label className="field"><span>Rows in one answer</span>
              <select value={r.rows ?? ''} onChange={(e) => put({ rows: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">As for every tool</option>
                {list(r.rows).filter((n) => n <= 1000).map((n) => <option key={n} value={n}>Up to {n.toLocaleString('en-US')}</option>)}
              </select>
            </label>
          </div>
          <div className="form-row">
            <label className="field"><span>Works from</span><input type="time" value={r.from ?? ''} onChange={(e) => put({ from: e.target.value || undefined })} /></label>
            <label className="field"><span>Works until</span><input type="time" value={r.until ?? ''} onChange={(e) => put({ until: e.target.value || undefined })} /></label>
          </div>
          <div className="form-row">
            <label className="field"><span>Columns it never sees</span><textarea rows={3} spellCheck={false} placeholder={'salary\nemail'} value={columns} onChange={(e) => setColumns(e.target.value)} /></label>
            <label className="field"><span>Tables it never sees</span><textarea rows={3} spellCheck={false} placeholder="payroll" value={tables} onChange={(e) => setTables(e.target.value)} /></label>
          </div>
          <label className="check"><input type="checkbox" checked={r.hidden.cover === true} onChange={(e) => put({ hidden: { tables: [], columns: [], ...(e.target.checked ? { cover: true } : {}) } })} />Cover personal data in every row it reads</label>
        </>
      )}
    </Modal>
  )
}
