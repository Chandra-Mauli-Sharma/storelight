import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { DIALECT_NAMES, translate, translates, type Dialect } from '../../shared/translate'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api } from './request'
import { Sql } from './Sql'
import { attempt, newQuery, toast, useApp } from './state'

/** Writes a query for another kind of database, and says what to look at. */
export function TranslateDialog({ sql, from, to, onClose }: { sql: string; from: Dialect; /** A connection to begin with. */ to: string | null; onClose: () => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const places = useMemo(() => profiles.filter((p) => translates(p.engine) && p.engine !== from), [profiles, from])
  const kinds = (Object.keys(DIALECT_NAMES) as Dialect[]).filter((k) => k !== from)
  const [picked, setPicked] = useState<string>(to ?? places[0]?.id ?? kinds[0]!)
  const place = places.find((p) => p.id === picked)
  const target = (place?.engine ?? picked) as Dialect
  const [helper, setHelper] = useState(false)
  useEffect(() => { void attempt(() => api.assistant()).then((s) => setHelper(Boolean(s?.ready))) }, [])
  const { text, notes, problem } = useMemo(() => {
    try { const t = translate(sql, from, target); return { text: t.sql, notes: t.notes, problem: '' } } catch (e) { return { text: sql, notes: [], problem: (e as Error).message } }
  }, [sql, from, target])
  const open = (help = false): void => {
    newQuery({ connectionId: place!.id, sql: text, ...(help ? { question: { text: `Write this ${DIALECT_NAMES[from]} query for ${DIALECT_NAMES[target]}, so that it gives the same rows.`, sql, extra: `A first version for ${DIALECT_NAMES[target]}:\n${text}\n\nWhat may be wrong in it:\n${notes.map((n) => `- ${n}`).join('\n')}` } } : {}) })
    onClose()
  }
  return (
    <Modal title="Translate a query" width={760} onClose={onClose} footer={<>
      <button onClick={() => { void navigator.clipboard.writeText(text); toast('Copied', 'good') }}><Icon name="copy" />Copy</button>
      {helper && place && notes.length > 0 && <button onClick={() => open(true)}><Icon name="spark" />Finish it with AI</button>}
      <span className="grow" /><button onClick={onClose}>Cancel</button>
      <button className="primary" disabled={!place} title={place ? '' : `Add a connection to ${DIALECT_NAMES[target]} first`} onClick={() => open()}>Open in a new tab</button>
    </>}>
      <div className="translate">
        <label className="field"><span>From {DIALECT_NAMES[from]} to</span><select value={picked} onChange={(e) => setPicked(e.target.value)}>
          {places.length > 0 && <optgroup label="Your connections">{places.map((p) => <option key={p.id} value={p.id}>{p.name}, {DIALECT_NAMES[p.engine as Dialect]}</option>)}</optgroup>}
          <optgroup label="Only the text">{kinds.map((k) => <option key={k} value={k}>{DIALECT_NAMES[k]}</option>)}</optgroup>
        </select></label>
        <div className="translate-sides">
          <section aria-label={DIALECT_NAMES[from]}><h3>{DIALECT_NAMES[from]}</h3><Sql className="block" engine={from} text={sql} /></section>
          <section aria-label="Translation"><h3>{DIALECT_NAMES[target]}</h3><Sql className="block" engine={target} text={text} /></section>
        </div>
        {problem ? <p className="bad" role="alert">{problem}</p> : notes.length > 0 ? <section aria-label="What to look at"><h3>What to look at</h3><ul>{notes.map((n) => <li key={n}>{n}</li>)}</ul></section> : <p className="muted">Everything in it has a rule. Run it once on both sides to be sure.</p>}
      </div>
    </Modal>
  )
}
