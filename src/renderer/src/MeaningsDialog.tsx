import { useEffect, useRef, useState, type ReactElement } from 'react'
import { LONGEST_MEANING, LONGEST_WORD, tidyMeanings, type Meaning } from '../../shared/meanings'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { profileOf } from './state'

const EMPTY: Meaning = { word: '', means: '' }

/** The words of the person that AI should know on one connection. */
export function MeaningsDialog({ connection, service, onSaved, onClose }: { connection: string; service: string; onSaved: (words: Meaning[]) => void; onClose: () => void }): ReactElement {
  const [words, setWords] = useState<Meaning[] | null>(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const list = useRef<HTMLUListElement>(null)
  useEffect(() => { void api.meanings(connection).then((w) => setWords(w.length ? w : [EMPTY]), (error: unknown) => setProblem(errorInfo(error).message)) }, [connection])
  const change = (at: number, next: Partial<Meaning>): void => { setProblem(''); setWords((all) => all!.map((w, i) => (i === at ? { ...w, ...next } : w))) }
  const add = (): void => {
    setWords((all) => [...all!, EMPTY])
    setTimeout(() => list.current?.querySelector<HTMLInputElement>('li:last-child input')?.focus())
  }
  const save = async (): Promise<void> => {
    const tidy = tidyMeanings(words!)
    if (tidy.problem) return setProblem(tidy.problem)
    setBusy(true)
    try {
      onSaved(await api.saveMeanings(connection, tidy.words))
    } catch (error) {
      setProblem(errorInfo(error).message)
      setBusy(false)
    }
  }
  return (
    <Modal title="Your own words" width={680} onClose={onClose} footer={<>
      <button disabled={!words} onClick={add}><Icon name="plus" />Add a word</button>
      <span className="grow" />
      <button onClick={onClose}>Cancel</button>
      <button className="primary" disabled={!words || busy} onClick={() => void save()}>Save</button>
    </>}>
      <p>Say once what a word means in {profileOf(connection)?.name ?? 'this database'}, and AI follows it in every answer. A meaning can be a sentence, or a condition as you would write it in a query.</p>
      {words && <ul className="meanings" ref={list}>
        {words.map((w, i) => (
          <li key={i}>
            <input aria-label={`Word ${i + 1}`} value={w.word} maxLength={LONGEST_WORD} placeholder="Active customer" onChange={(e) => change(i, { word: e.target.value })} />
            <textarea aria-label={`Meaning ${i + 1}`} rows={2} value={w.means} maxLength={LONGEST_MEANING} placeholder="A customer with a paid order in the last 90 days" onChange={(e) => change(i, { means: e.target.value })} />
            <button className="icon-button" aria-label={`Remove ${w.word || `word ${i + 1}`}`} title="Remove" onClick={() => { setProblem(''); setWords((all) => all!.filter((_, n) => n !== i)) }}><Icon name="close" size={13} /></button>
          </li>
        ))}
      </ul>}
      {problem && <p className="bad" role="alert">{problem}</p>}
      <p className="muted small">They are kept on this computer and sent to {service} with each question about this connection. AI tools that may use the connection through MCP see them too.</p>
    </Modal>
  )
}
