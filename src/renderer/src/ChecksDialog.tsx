import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react'
import { checkProblem, CHECKS, checksSql, checkText, MAX_CHECKS, suggestChecks, wholeTable, wrongRowsSql, type CheckKind, type DataCheck } from '../../shared/dataChecks'
import type { SqlEngine } from '../../shared/rows'
import { isClipped, type Cell, type DbErrorInfo, type ProfileSummary, type ResultSet, type TableColumn, type TableDetail } from '../../shared/types'
import { formatCount } from './actions'
import { Modal, Nothing } from './dialogs'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { newSchedule, ScheduleDialog } from './Schedules'
import { attempt, catalogDatabase, newQuery, toast } from './state'

/** How many of the first rows are looked at for suggestions. */
const LOOKED_AT = 1000
const WHOLE: CheckKind[] = ['rows', 'rule']
const forColumn = (c: TableColumn): CheckKind[] => [
  'filled', 'unique', 'oneOf', ...(c.kind === 'number' || c.kind === 'temporal' ? (['between'] as const) : []), ...(c.kind === 'text' ? (['email'] as const) : []), 'exists', ...(c.kind === 'temporal' ? (['recent'] as const) : []),
]
type Found = { wrong: number } | { error: string }
const same = (a: Omit<DataCheck, 'id'>, b: Omit<DataCheck, 'id'>): boolean => a.kind === b.kind && a.column === b.column && a.table === b.table
const textOf = (cell: Cell | undefined): string => (cell === null || cell === undefined ? '' : isClipped(cell) ? cell.preview : cell)

/** The rules that the rows of a table should keep. */
export function ChecksDialog({ profile, database, schema, table, onClose }: { profile: ProfileSummary; database: string; schema: string; table: string; onClose: () => void }): ReactElement {
  const engine = profile.engine as SqlEngine
  const where = catalogDatabase(profile.id, database)
  const [detail, setDetail] = useState<TableDetail | null>(null)
  const [names, setNames] = useState<Record<string, string[]>>({})
  const [checks, setChecks] = useState<DataCheck[]>([])
  const [found, setFound] = useState<Record<string, Found>>({})
  const [ideas, setIdeas] = useState<DataCheck[] | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<DataCheck | null>(null)
  const [scheduling, setScheduling] = useState(false)
  const [phase, setPhase] = useState('')
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const slot = useRef(`checks-${crypto.randomUUID()}`)
  const busy = phase !== ''

  useEffect(() => {
    void Promise.all([api.table(profile.id, where, schema, table), api.dataChecks(profile.id, database, schema, table)])
      .then(([d, c]) => { setDetail(d); setChecks(c) }, (e: unknown) => setError(errorInfo(e)))
    // Only for choosing another table, so the window works without it.
    void api.columns(profile.id, where, schema).then(setNames, () => {})
    return () => void api.closeTab(profile.id, slot.current).catch(() => {})
  }, [])

  const run = async (sql: string): Promise<ResultSet> => {
    const { outcomes } = await api.run(profile.id, { tab: slot.current, database, script: sql, maxRows: MAX_CHECKS, manualCommit: false, repeated: true })
    const failed = outcomes.find((o) => o.error)?.error
    if (failed) throw Object.assign(new Error(failed.message), { info: failed })
    return outcomes.at(-1)!.results[0]!
  }
  const save = async (next: DataCheck[]): Promise<void> => {
    if (!detail || !(await attempt(async () => { await api.saveDataChecks(profile.id, database, schema, table, next); return true }))) return
    setChecks(next)
    // A schedule holds the query itself, so it has to hear about the change.
    const mine = ((await attempt(() => api.schedules())) ?? []).filter((s) => s.connectionId === profile.id && s.database === database && s.checks?.schema === schema && s.checks.table === table)
    for (const { running: _running, ...s } of mine) await attempt(() => (next.length ? api.saveSchedule({ ...s, sql: checksSql(next, detail, engine) }) : api.removeSchedule(s.id)))
    if (mine.length && !next.length) toast('The schedule of these checks was removed too')
  }
  const check = async (list = checks): Promise<void> => {
    if (!detail || !list.length) return
    setError(null)
    setPhase('Checking')
    const gone = list.filter((c) => checkProblem(c, detail))
    const usable = list.filter((c) => !gone.includes(c))
    const next: Record<string, Found> = Object.fromEntries(gone.map((c) => [c.id, { error: checkProblem(c, detail)! }]))
    try {
      const { rows } = usable.length ? await run(checksSql(usable, detail, engine, true)) : { rows: [] }
      for (const r of rows) next[usable[Number(textOf(r[0])) - 1]!.id] = { wrong: Number(textOf(r[2])) }
    } catch (e) {
      const info = errorInfo(e)
      if (info.code === 'CANCELLED') return setPhase('')
      // One of them does not work, so each is asked alone to find out which.
      for (const c of usable) {
        try {
          next[c.id] = { wrong: Number(textOf((await run(checksSql([c], detail, engine, true))).rows[0]?.[2])) }
        } catch (alone) { next[c.id] = { error: errorInfo(alone).message } }
      }
    }
    setFound((f) => ({ ...f, ...next }))
    setPhase('')
  }
  const suggest = async (): Promise<void> => {
    if (!detail) return
    setError(null)
    setPhase('Looking at the first rows')
    try {
      const page = await api.browse(profile.id, slot.current, database, { schema, table, filters: [], rawWhere: '', sort: null, limit: LOOKED_AT, offset: 0 })
      const order = detail.columns.map((c) => page.result.columns.findIndex((r) => r.name === c.name))
      const others = Object.entries(names).map(([name, columns]) => ({ name, key: columns.find((c) => c.toLowerCase() === 'id') ?? null }))
      const list = suggestChecks(detail, page.result.rows.map((r) => order.map((i) => r[i] ?? null)), others).filter((s) => !checks.some((c) => same(c, s))).map((s) => ({ ...s, id: crypto.randomUUID() }))
      setIdeas(list)
      setChosen(new Set(list.map((c) => c.id)))
    } catch (e) { setError(errorInfo(e)) } finally { setPhase('') }
  }
  const keep = (c: DataCheck): void => {
    const next = checks.some((x) => x.id === c.id) ? checks.map((x) => (x.id === c.id ? c : x)) : [...checks, c]
    setEditing(null)
    void save(next).then(() => check([c]))
  }
  const addIdeas = (): void => {
    const added = ideas!.filter((c) => chosen.has(c.id)).slice(0, MAX_CHECKS - checks.length)
    setIdeas(null)
    void save([...checks, ...added]).then(() => check(added))
  }

  if (scheduling && detail) return <ScheduleDialog schedule={{ ...newSchedule({ name: `Checks of ${table}`, connectionId: profile.id, database, sql: checksSql(checks, detail, engine) }), tell: 'rows', checks: { schema, table } }} onClose={() => setScheduling(false)} />
  const failing = checks.filter((c) => { const f = found[c.id]; return f && (!('wrong' in f) || f.wrong > 0) }).length
  const known = checks.length > 0 && checks.every((c) => found[c.id])
  return (
    <Modal title={`Check the data of ${table}`} width={720} onClose={onClose} footer={<>
      {busy ? <span className="muted" role="status"><span className="spinner" /> {phase}</span> : known && <span className={failing ? 'bad' : 'good'} role="status">{failing ? `${failing} of ${checks.length} ${checks.length === 1 ? 'check fails' : 'checks fail'}` : checks.length === 1 ? 'The check passes' : `All ${checks.length} checks pass`}</span>}
      <span className="grow" />
      {busy ? <button onClick={() => void api.cancel(profile.id, slot.current)}><Icon name="stop" />Stop</button> : <>
        <button disabled={!checks.length} onClick={() => setScheduling(true)}><Icon name="schedule" />Run on a schedule…</button>
        <button className="primary" disabled={!checks.length} onClick={() => void check()}><Icon name="run" />Check now</button>
      </>}
    </>}>
      {!detail ? !error && <p className="muted">Reading the table</p> : (
        <div className="data-checks">
          {!checks.length && !editing && !ideas && <Nothing icon="check"><p>Say what should always be true of this table, such as that every order has a customer.<br />Storelight counts the rows that break it, now or on a schedule.</p></Nothing>}
          {checks.length > 0 && <ul aria-label="Checks">
            {checks.map((c) => {
              const f = found[c.id]
              const wrong = f && 'wrong' in f ? f.wrong : 0
              const query = wrong > 0 ? wrongRowsSql(c, detail, engine) : null
              if (editing?.id === c.id) return <li key={c.id}><CheckForm first={editing} detail={detail} names={names} onSave={keep} onCancel={() => setEditing(null)} /></li>
              return (
                <li key={c.id} aria-label={checkText(c)} data-state={!f ? undefined : 'error' in f ? 'error' : wrong ? 'wrong' : 'fine'}>
                  <span className="mark">{f && <Icon name={'error' in f || wrong ? 'warning' : 'check'} />}</span>
                  <div className="what"><strong>{checkText(c)}</strong>
                    {f && <span className={'error' in f || wrong ? 'bad small' : 'muted small'}>{'error' in f ? f.error : !wrong ? 'Passes' : c.kind === 'recent' ? 'Nothing that new' : c.kind === 'rows' ? `${formatCount(wrong)} too few` : c.kind === 'unique' ? `${formatCount(wrong)} ${wrong === 1 ? 'value is' : 'values are'} there more than once` : `${formatCount(wrong)} ${wrong === 1 ? 'row breaks' : 'rows break'} it`}</span>}
                  </div>
                  {query && <button onClick={() => { newQuery({ title: checkText(c).slice(0, 40), connectionId: profile.id, database, sql: query }); onClose() }}>Show the rows</button>}
                  <button className="icon-button" aria-label={`Change ${checkText(c)}`} title="Change" disabled={busy} onClick={() => setEditing(c)}><Icon name="edit" /></button>
                  <button className="icon-button" aria-label={`Remove ${checkText(c)}`} title="Remove" disabled={busy} onClick={() => void save(checks.filter((x) => x.id !== c.id))}><Icon name="trash" /></button>
                </li>
              )
            })}
          </ul>}
          {ideas && <div className="ideas">
            {ideas.length ? <>
              <p>The first rows keep these rules. Choose the ones that should always be true.</p>
              {ideas.map((c) => <label key={c.id} className="check"><input type="checkbox" checked={chosen.has(c.id)} onChange={(e) => setChosen((s) => { const next = new Set(s); if (e.target.checked) next.add(c.id); else next.delete(c.id); return next })} />{checkText(c)}</label>)}
              <div className="row"><button className="primary" disabled={!chosen.size} onClick={addIdeas}>Add {chosen.size} {chosen.size === 1 ? 'check' : 'checks'}</button><button onClick={() => setIdeas(null)}>Cancel</button></div>
            </> : <p className="muted">Nothing in the first rows gives a new idea. <button className="link" onClick={() => setIdeas(null)}>Close</button></p>}
          </div>}
          {editing && !checks.some((c) => c.id === editing.id) && <CheckForm first={editing} detail={detail} names={names} onSave={keep} onCancel={() => setEditing(null)} />}
          {!editing && !ideas && <div className="row">
            <button disabled={busy || checks.length >= MAX_CHECKS} onClick={() => setEditing({ id: crypto.randomUUID(), kind: 'filled', column: detail.columns[0]?.name ?? '' })}><Icon name="plus" />Add a check</button>
            <button disabled={busy} onClick={() => void suggest()}><Icon name="spark" />Suggest checks</button>
          </div>}
        </div>
      )}
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}

function CheckForm({ first, detail, names, onSave, onCancel }: { first: DataCheck; detail: TableDetail; names: Record<string, string[]>; onSave: (c: DataCheck) => void; onCancel: () => void }): ReactElement {
  const [c, setC] = useState(first)
  const [list, setList] = useState((first.values ?? []).join('\n'))
  const [problem, setProblem] = useState<string | null>(null)
  const column = detail.columns.find((x) => x.name === c.column)
  const kinds = column ? forColumn(column) : WHOLE
  const set = (change: Partial<DataCheck>): void => { setC({ ...c, ...change }); setProblem(null) }
  const setColumn = (name: string): void => {
    const next = detail.columns.find((x) => x.name === name)
    const allowed = next ? forColumn(next) : WHOLE
    set({ column: name, ...(allowed.includes(c.kind) ? {} : { kind: allowed[0]!, ...(allowed[0] === 'rows' ? { count: 1 } : {}) }) })
  }
  const submit = (e: FormEvent): void => {
    e.preventDefault()
    const { id, kind } = c
    // Only what belongs to this kind is kept.
    const clean: DataCheck = {
      id, kind, column: wholeTable(kind) ? '' : c.column, ...(kind === 'oneOf' ? { values: [...new Set(list.split('\n').map((v) => v.trim()).filter(Boolean))] } : {}), ...(kind === 'between' ? { min: c.min ?? '', max: c.max ?? '' } : {}),
      ...(kind === 'exists' ? { table: c.table ?? '', other: c.other ?? '' } : {}), ...(kind === 'recent' || kind === 'rows' ? { count: c.count ?? 0 } : {}), ...(kind === 'rule' ? { sql: c.sql ?? '' } : {}),
    }
    const wrong = checkProblem(clean, detail)
    if (wrong) setProblem(wrong)
    else onSave(clean)
  }
  return (
    <form className="check-form" aria-label="Check" onSubmit={submit}>
      <div className="row">
        <select autoFocus aria-label="Column" value={c.column} onChange={(e) => setColumn(e.target.value)}><option value="">The table</option>{detail.columns.map((x) => <option key={x.name} value={x.name}>{x.name}</option>)}</select>
        <select aria-label="Rule" value={c.kind} onChange={(e) => { const kind = e.target.value as CheckKind; set({ kind, ...(kind === 'recent' ? { count: 24 } : kind === 'rows' ? { count: 1 } : {}) }) }}>{kinds.map((k) => <option key={k} value={k}>{CHECKS[k]}</option>)}</select>
        {c.kind === 'between' && <><input aria-label="Lowest" placeholder="Lowest" value={c.min ?? ''} onChange={(e) => set({ min: e.target.value })} /><span className="muted">and</span><input aria-label="Highest" placeholder="Highest" value={c.max ?? ''} onChange={(e) => set({ max: e.target.value })} /></>}
        {c.kind === 'exists' && <>
          <select aria-label="Other table" value={c.table ?? ''} onChange={(e) => set({ table: e.target.value, other: names[e.target.value]?.find((n) => n.toLowerCase() === 'id') ?? names[e.target.value]?.[0] ?? '' })}><option value="">Choose a table</option>{Object.keys(names).map((n) => <option key={n} value={n}>{n}</option>)}</select>
          {c.table && <select aria-label="Column there" value={c.other ?? ''} onChange={(e) => set({ other: e.target.value })}>{(names[c.table] ?? []).map((n) => <option key={n} value={n}>{n}</option>)}</select>}
        </>}
        {(c.kind === 'recent' || c.kind === 'rows') && <><input className="count" aria-label={c.kind === 'recent' ? 'Hours' : 'Rows'} inputMode="numeric" value={c.count || ''} onChange={(e) => set({ count: Number(e.target.value.replace(/\D/g, '')) })} />{c.kind === 'recent' && <span className="muted">hours old at most</span>}</>}
      </div>
      {c.kind === 'oneOf' && <textarea aria-label="Values that are allowed" placeholder={'One value on each line'} rows={4} value={list} onChange={(e) => { setList(e.target.value); setProblem(null) }} />}
      {c.kind === 'rule' && <><input className="mono" aria-label="Condition" placeholder="shipped_at IS NULL OR shipped_at >= ordered_at" spellCheck={false} value={c.sql ?? ''} onChange={(e) => set({ sql: e.target.value })} /><span className="muted small">A condition in SQL that is true for every good row.</span></>}
      <div className="row"><button className="primary">Save check</button><button type="button" onClick={onCancel}>Cancel</button>{problem && <span className="bad small" role="alert">{problem}</span>}</div>
    </form>
  )
}
