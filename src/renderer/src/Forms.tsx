import { useEffect, useMemo, useState, type FormEvent, type ReactElement } from 'react'
import { formatBlock } from '../../shared/copy'
import { findParams } from '../../shared/params'
import { EVERYONE, FIELD_KINDS, type TeamField, type TeamForm, type TeamFormResult, type TeamPerson } from '../../shared/team'
import type { SavedQuery } from '../../shared/types'
import { formatCount } from './actions'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { Table } from './NotebookTab'
import { Rehearsed } from './Rehearse'
import { api, errorInfo } from './request'
import { attempt, profileOf, setState, toast, useApp } from './state'
import { openTeam, teamApi } from './team'

/** The forms that this person may fill in, or one of them. */
export function Forms({ turn, open, admin }: { turn: number; open: string | undefined; admin: boolean }): ReactElement {
  const [all, setAll] = useState<TeamForm[] | null>(null)
  useEffect(() => void attempt(() => teamApi.teamForms()).then((f) => f && setAll(f)), [turn])
  if (!all) return <p className="empty">Reading</p>
  const one = open && all.find((f) => f.id === open)
  if (one) return <Form key={one.id} form={one} />
  const remove = async (f: TeamForm): Promise<void> => {
    if (await ask({ title: `Remove ${f.name}?`, confirm: 'Remove', danger: true, body: <p>Nobody can fill it in any more. What was done with it stays in the record.</p> })) await attempt(() => teamApi.removeForm(f.id))
  }
  const link = async (f: TeamForm): Promise<void> => { if (await attempt(async () => { await api.copy(`${location.origin}/#form=${f.id}`); return true })) toast('Copied', 'good') }
  return (
    <>
      {open && <p className="muted">That form is gone, or is not for you.</p>}
      {!all.length ? <div className="empty"><p><strong>No forms yet</strong></p><p>{admin ? 'Write a query with names such as :city in it, and others run it by filling in the values. They need no SQL, and no right to the database.' : 'An administrator can make forms for things that you do often, such as looking up a customer.'}</p></div> : (
        <ul className="team-list team-forms">{all.map((f) => (
          <li key={f.id} aria-label={f.name}>
            <button className="link" onClick={() => openTeam('forms', f.id)}>{f.name}</button>
            <span className="muted">{f.about}</span>
            <span className="actions">
              <span className="muted">{f.changes ? (f.approval ? 'Asks for a change' : 'Changes data') : 'Reads'}</span>
              {admin && <>
                <button className="icon-button" aria-label={`Copy a link to ${f.name}`} title="Copy a link" onClick={() => void link(f)}><Icon name="copy" /></button>
                <button className="icon-button" aria-label={`Edit ${f.name}`} title="Edit" onClick={() => setState({ sharing: { type: 'form', form: f } })}><Icon name="edit" /></button>
                <button className="icon-button" aria-label={`Remove ${f.name}`} title="Remove" onClick={() => void remove(f)}><Icon name="trash" /></button>
              </>}
            </span>
          </li>
        ))}</ul>
      )}
    </>
  )
}

function Form({ form: f }: { form: TeamForm }): ReactElement {
  const [values, setValues] = useState<Record<string, string>>({})
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [done, setDone] = useState<TeamFormResult | null>(null)
  const work = async (what: () => Promise<TeamFormResult>): Promise<void> => {
    setBusy(true)
    setProblem('')
    try { setDone(await what()) } catch (error) { setDone(null); setProblem(errorInfo(error).message) } finally { setBusy(false) }
  }
  const run = (e: FormEvent): void => { e.preventDefault(); if (!busy) void work(() => teamApi.runForm(f.id, values, reason)) }
  // What is shown belongs to the values that were there. With other values, a change is looked at again.
  const set = (name: string, value: string): void => { setValues({ ...values, [name]: value }); if (done && !done.set) setDone(null) }
  const { set: rows, report, request } = done ?? {}
  const save = (): void => void attempt(async () => { await api.saveText(`${f.name}.csv`, `\ufeff${formatBlock({ columns: rows!.columns, rows: rows!.rows }, 'csv', f.engine, null).text}`) })
  return (
    <section aria-label={f.name} className="team-form">
      <header><button className="quiet" onClick={() => openTeam('forms')}><Icon name="chevron" className="back" />All forms</button></header>
      <h2>{f.name}</h2>
      {f.about && <p className="muted">{f.about}</p>}
      <form onSubmit={run}>
        {f.fields.map((field, i) => <Field key={field.name} field={field} first={i === 0} value={values[field.name] ?? ''} onChange={(v) => set(field.name, v)} />)}
        {f.approval && <label className="field"><span>Why is it needed?</span><textarea rows={2} required value={reason} onChange={(e) => { setReason(e.target.value); setDone(null) }} /></label>}
        <button className={report || request ? undefined : 'primary'} disabled={busy}>{busy ? <><span className="spinner" /> Working</> : f.approval ? 'Ask for this change' : f.changes ? 'See what changes' : 'Show'}</button>
      </form>
      {problem && <p className="bad" role="alert">{problem}</p>}
      {!f.changes && (
        <details className="form-api">
          <summary>Use it from a program</summary>
          <p className="muted">A script, a spreadsheet or another service gets the same rows from this address, as JSON. Add <code>format=csv</code> for a CSV file. The key is one that you make under <em>You</em>, <em>Connect an AI tool</em>, and the record shows each call.</p>
          <pre><code>{`curl -H "Authorization: Bearer sl_…" "${location.origin}/v1/forms/${f.id}${f.fields.length ? `?${f.fields.map((x) => `${encodeURIComponent(x.name)}=${encodeURIComponent(values[x.name] ?? '')}`).join('&')}` : ''}"`}</code></pre>
        </details>
      )}
      {rows && <div className="form-result">
        <Table set={rows} engine={f.engine} />
        {rows.rows.length > 0 && <p className="cell-note muted"><span>{formatCount(rows.rows.length)} {rows.rows.length === 1 ? 'row' : 'rows'}{rows.truncated ? ', and there are more' : ''}</span><span className="grow" /><button className="link" onClick={save}>Save as CSV</button></p>}
      </div>}
      {report && <div className="form-result" role="status">
        <p>{report.applied ? <strong>Saved.</strong> : report.differs ? <span className="risk">The data has changed since you looked. Nothing was saved. This is what it does now:</span> : 'This is what changes. Nothing is saved yet.'}</p>
        <Rehearsed report={report} />
        {!report.applied && report.tables.some((t) => t.changed + t.added + t.removed > 0) && <p><button className="primary" data-deliberate disabled={busy} onClick={() => void work(async () => ({ report: await teamApi.applyForm(f.id, report.token) }))}>Save this change</button></p>}
      </div>}
      {request && <div className="form-result" role="status">
        <p>Someone else now sees this, and you hear when they answer.{request.report ? ' This is what it does:' : ''}</p>
        {request.report && <Rehearsed report={request.report} />}
      </div>}
    </section>
  )
}

function Field({ field: f, value, first, onChange }: { field: TeamField; value: string; first: boolean; onChange: (value: string) => void }): ReactElement {
  const rest = { value, required: !f.optional, autoFocus: first }
  return (
    <label className="field"><span>{f.label}{f.optional && <span className="muted"> (may stay empty)</span>}</span>
      {f.kind === 'choice' || f.kind === 'yesno'
        ? <select {...rest} onChange={(e) => onChange(e.target.value)}><option value="">{f.optional ? 'Nothing' : 'Choose'}</option>{f.kind === 'yesno' ? <><option value="yes">Yes</option><option value="no">No</option></> : f.choices.map((c) => <option key={c}>{c}</option>)}</select>
        : <input {...rest} type={f.kind === 'date' ? 'date' : 'text'} inputMode={f.kind === 'number' ? 'decimal' : undefined} onChange={(e) => onChange(e.target.value)} />}
    </label>
  )
}

/** Makes a form out of a query. */
export function FormDialog({ form, from, onClose }: { form: TeamForm | null; from?: { sql: string; name: string; connectionId: string | null; database: string } | undefined; onClose: () => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const [draft, setDraft] = useState<TeamForm>(() => form ?? { id: crypto.randomUUID(), name: from?.name ?? '', about: '', connectionId: (from?.connectionId && profileOf(from.connectionId)?.id) || (profiles[0]?.id ?? ''), database: from?.database ?? '', sql: from?.sql ?? '', fields: [], people: [EVERYONE], approval: false, changes: false, engine: 'mysql' })
  const [people, setPeople] = useState<TeamPerson[]>([])
  const [saved, setSaved] = useState<SavedQuery[]>([])
  const [problem, setProblem] = useState('')
  useEffect(() => void attempt(() => Promise.all([teamApi.teamPeople(), api.savedQueries()])).then((r) => { if (r) { setPeople(r[0]); setSaved(r[1]) } }), [])
  const set = (change: Partial<TeamForm>): void => setDraft((d) => ({ ...d, ...change }))
  const engine = profileOf(draft.connectionId)?.engine ?? draft.engine
  const fields = useMemo(() => findParams(draft.sql, engine).map((p): TeamField => draft.fields.find((f) => f.name === p.name) ?? { name: p.name, label: p.name.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase()), kind: p.kind === 'number' ? 'number' : 'text', choices: [], optional: false }), [draft, engine])
  const change = (name: string, next: Partial<TeamField>): void => set({ fields: fields.map((f) => (f.name === name ? { ...f, ...next } : f)) })
  const everyone = draft.people.includes(EVERYONE)
  const save = async (): Promise<void> => {
    try { const next = await teamApi.saveForm({ ...draft, fields }); onClose(); openTeam('forms', next.id) } catch (error) { setProblem(errorInfo(error).message) }
  }
  return (
    <Modal title={form ? `Edit ${form.name}` : 'New form'} width={760} onClose={onClose} footer={<><span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" disabled={!draft.name.trim() || !draft.sql.trim() || !draft.connectionId} onClick={() => void save()}>Save</button></>}>
      <div className="form-two">
        <label className="field"><span>Name</span><input autoFocus value={draft.name} placeholder="Look up a customer" onChange={(e) => set({ name: e.target.value })} /></label>
        <label className="field"><span>What it is for</span><input value={draft.about} onChange={(e) => set({ about: e.target.value })} /></label>
        <label className="field"><span>Connection</span><select value={draft.connectionId} onChange={(e) => set({ connectionId: e.target.value })}>{profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label className="field"><span>Database, if not the usual one</span><input value={draft.database} onChange={(e) => set({ database: e.target.value })} /></label>
      </div>
      {!form && saved.length > 0 && <label className="field"><span>Start from a saved query</span><select value="" onChange={(e) => { const q = saved.find((x) => x.id === e.target.value); if (q) set({ sql: q.sql, name: draft.name || q.name, database: q.database, ...(profileOf(q.connectionId) ? { connectionId: q.connectionId! } : {}) }) }}><option value="">Choose</option>{saved.map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}</select></label>}
      <label className="field"><span>Query, with a name such as :city for each value, and without quotes around it</span><textarea className="form-sql" spellCheck={false} rows={6} value={draft.sql} placeholder="SELECT name, city FROM customers WHERE city = :city" onChange={(e) => set({ sql: e.target.value })} /></label>
      {fields.length > 0 && <div className="form-fields">{fields.map((f) => (
        <div key={f.name} role="group" aria-label={f.name}>
          <code>:{f.name}</code>
          <input aria-label={`What people see for ${f.name}`} value={f.label} onChange={(e) => change(f.name, { label: e.target.value })} />
          <select aria-label={`Kind of ${f.name}`} value={f.kind} onChange={(e) => change(f.name, { kind: e.target.value as TeamField['kind'] })}>{Object.entries(FIELD_KINDS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select>
          <label className="check"><input type="checkbox" checked={f.optional} onChange={(e) => change(f.name, { optional: e.target.checked })} />May stay empty</label>
          {f.kind === 'choice' && <label className="field"><span>What can be chosen, one on each line</span><textarea rows={3} value={f.choices.join('\n')} onChange={(e) => change(f.name, { choices: e.target.value.split('\n') })} /></label>}
        </div>
      ))}</div>}
      <fieldset className="form-people"><legend>Who may use it</legend>
        <label className="check"><input type="checkbox" checked={everyone} onChange={(e) => set({ people: e.target.checked ? [EVERYONE] : [] })} />Everyone</label>
        {!everyone && people.filter((p) => p.state !== 'off' && !p.admin).map((p) => <label key={p.id} className="check"><input type="checkbox" checked={draft.people.includes(p.id)} onChange={(e) => set({ people: e.target.checked ? [...draft.people, p.id] : draft.people.filter((x) => x !== p.id) })} />{p.name}</label>)}
      </fieldset>
      <label className="check"><input type="checkbox" checked={draft.approval} onChange={(e) => set({ approval: e.target.checked })} />If it changes data, someone else says yes first</label>
      <p className="muted small">Whoever may use it can run exactly this query, also without any right to {profileOf(draft.connectionId)?.name ?? 'the connection'}. Administrators can use every form.</p>
      {problem && <p className="bad" role="alert">{problem}</p>}
    </Modal>
  )
}
