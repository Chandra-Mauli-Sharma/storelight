import { useState, type ReactElement } from 'react'
import { fillParams, findParams, type Param, type ParamKind, type ParamValue } from '../../shared/params'
import type { Engine } from '../../shared/types'
import { ask } from './dialogs'
import { toast } from './state'

/** The last value of each name, so that running again only needs Enter. */
const last = new Map<string, ParamValue>()

/** Asks for the values of :names in a query. Returns the finished SQL, or null when the person cancels. */
export async function withParams(sql: string, engine: Engine): Promise<string | null> {
  const params = findParams(sql, engine)
  if (!params.length) return sql
  const values: Record<string, ParamValue> = Object.fromEntries(params.map((p) => [p.name, last.get(p.name) ?? { kind: p.kind, text: '' }]))
  const answer = await ask({ title: params.length === 1 ? 'Value for this query' : 'Values for this query', confirm: 'Run', width: 520, body: <Fields params={params} values={values} /> })
  if (!answer) return null
  for (const [name, value] of Object.entries(values)) last.set(name, value)
  try {
    return fillParams(sql, engine, values)
  } catch (error) {
    toast((error as Error).message, 'bad')
    return null
  }
}

/** The values given last for the names in a query. */
export const lastValues = (sql: string, engine: Engine): Map<string, ParamValue> => new Map(findParams(sql, engine).flatMap((p) => { const v = last.get(p.name); return v ? [[p.name, v] as const] : [] }))

const KINDS: Record<ParamKind, string> = { text: 'Value', number: 'Number', sql: 'SQL', null: 'NULL' }

function Fields({ params, values }: { params: Param[]; values: Record<string, ParamValue> }): ReactElement {
  const [, redraw] = useState(0)
  const set = (name: string, change: Partial<ParamValue>): void => { values[name] = { ...values[name]!, ...change }; redraw((n) => n + 1) }
  return (
    <div className="params">
      {params.map(({ name }, i) => (
        <div key={name} style={{ display: 'contents' }}>
          <label htmlFor={`param-${name}`}>:{name}</label>
          <input id={`param-${name}`} autoFocus={i === 0} value={values[name]!.kind === 'null' ? '' : values[name]!.text} disabled={values[name]!.kind === 'null'} onChange={(e) => set(name, { text: e.target.value })} />
          <select aria-label={`Type of ${name}`} value={values[name]!.kind} onChange={(e) => set(name, { kind: e.target.value as ParamKind })}>
            {Object.entries(KINDS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
          </select>
        </div>
      ))}
    </div>
  )
}
