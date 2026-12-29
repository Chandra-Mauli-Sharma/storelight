import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { CODE_FILES, CODE_KINDS, codeKinds, codeOptions, writeCode, type CodeKind, type CodeOptions, type CodeTables } from '../../shared/codeFrom'
import type { DbErrorInfo, ProfileSummary } from '../../shared/types'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { attempt, catalogDatabase, toast } from './state'

const LAST = 'code-kind'
const kept = (kind: CodeKind): Partial<CodeOptions> => { try { return JSON.parse(localStorage.getItem(`${LAST}/${kind}`) ?? '{}') as Partial<CodeOptions> } catch { return {} } }

/** Shows a table, or every table of a schema, as code to copy or to save. */
export function CodeDialog({ profile, database, schema, table, first, onClose }: { profile: ProfileSummary; database: string; schema: string; table?: string; first?: CodeKind; onClose: () => void }): ReactElement {
  const { engine } = profile
  const kinds = codeKinds(engine)
  const [kind, setKind] = useState<CodeKind>(() => { const last = first ?? (localStorage.getItem(LAST) as CodeKind | null); return last && kinds.includes(last) ? last : kinds[0]! })
  const [all, setAll] = useState<Partial<Record<CodeKind, CodeOptions>>>({})
  const options = all[kind] ?? { ...codeOptions(kind, engine), ...kept(kind) }
  const [tables, setTables] = useState<CodeTables | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  useEffect(() => {
    let gone = false
    api.codeTables(profile.id, catalogDatabase(profile.id, database), schema, table ?? null).then((t) => { if (!gone) setTables(t) }, (e: unknown) => { if (!gone) setError(errorInfo(e)) })
    return () => { gone = true }
  }, [profile.id, database, schema, table])
  const text = useMemo(() => (tables ? writeCode(kind, tables, engine, options) : ''), [tables, kind, engine, JSON.stringify(options)])
  const set = (change: Partial<CodeOptions>): void => {
    const next = { ...options, ...change }
    setAll({ ...all, [kind]: next })
    localStorage.setItem(`${LAST}/${kind}`, JSON.stringify(next))
  }
  const choose = (next: CodeKind): void => { setKind(next); if (!first) localStorage.setItem(LAST, next) }
  const check = (name: 'camel' | 'singular' | 'fresh', label: string, title: string): ReactElement => <label className="check" title={title}><input type="checkbox" checked={options[name]} onChange={(e) => set({ [name]: e.target.checked })} /><span>{label}</span></label>
  const empty = tables !== null && !tables.tables.length
  return (
    <Modal title={table ? `${table} as code` : `${schema || database} as code`} width={820} onClose={onClose} footer={<>
      <button disabled={!text} onClick={() => void attempt(async () => { const path = await api.saveText(CODE_FILES[kind], text); if (path) toast('Saved', 'good') })}><Icon name="download" />Save as a file</button>
      <span className="grow" /><button onClick={onClose}>Close</button>
      <button className="primary" disabled={!text || empty} onClick={() => { void api.copy(text); toast('Copied', 'good') }}><Icon name="copy" />Copy</button>
    </>}>
      <div className="code-choices">
        <div className="segments" role="tablist" aria-label="Language">{kinds.map((k) => <button key={k} role="tab" aria-selected={k === kind} onClick={() => choose(k)}>{CODE_KINDS[k]}</button>)}</div>
        <span className="grow" />
        {kind !== 'dbml' && check('singular', 'Singular names', 'Order in place of Orders')}
        {kind !== 'dbml' && check('camel', 'camelCase', 'customerId in place of customer_id')}
        {kind === 'typescript' && check('fresh', 'New rows too', 'A second type for a row that is not saved yet, without the columns that the database fills in')}
        {(kind === 'typescript' || kind === 'drizzle') && engine !== 'sqlite' && <>
          <label className="check"><span>Large numbers</span><select value={options.big} onChange={(e) => set({ big: e.target.value as CodeOptions['big'] })}>{(['string', 'number', 'bigint'] as const).filter((b) => kind !== 'drizzle' || b !== 'string').map((b) => <option key={b} value={b}>{b}</option>)}</select></label>
          <label className="check"><span>Dates</span><select value={options.dates} onChange={(e) => set({ dates: e.target.value as CodeOptions['dates'] })}>{(['Date', 'string'] as const).map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
        </>}
      </div>
      {error ? <ErrorPanel error={error} /> : !tables ? <p className="muted">Reading the tables</p> : empty ? <p className="empty">There are no tables here yet.</p> : <div className="code-text"><Sql engine={kind === 'dbml' ? undefined : 'mongodb'} text={text} /></div>}
      {tables !== null && tables.more > 0 && <p className="muted small">{`Only the first ${tables.tables.length} tables are here. ${tables.more} more were left out.`}</p>}
      {kind === 'prisma' && !empty && <p className="muted small">This goes into your schema.prisma, below the generator and the datasource.</p>}
    </Modal>
  )
}
