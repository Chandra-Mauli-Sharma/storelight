import { Fragment, useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type ReactElement, type Ref } from 'react'
import { addPictures, pictureFiles, urlOf } from './pictures'
import { MOST_PICTURES, type AssistantPicture, describeRows, firstQuestions, readAnswer, SENT_ROWS, SERVICES, type AssistantService, type AssistantSettings, type AssistantStatus, type AssistantStep, type AssistantTurn } from '../../shared/assistant'
import type { DiagramKey } from '../../shared/diagram'
import type { Catalog } from '../../shared/entities'
import { unknownNames } from '../../shared/names'
import type { Engine, DbErrorInfo, ResultSet } from '../../shared/types'
import { ask } from './dialogs'
import { Icon } from './icons'
import { ToolsDialog } from './AskTools'
import { MeaningsDialog } from './MeaningsDialog'
import { AskTogetherDialog, saveAlso, savedAlso, type Also } from './AskTogether'
import { connect as open, formatCount } from './actions'
import { Sql } from './Sql'
import { api, errorInfo, SAVED_IN } from './request'
import { getState, newQuery, profileOf, toast, useApp } from './state'

interface About { sql: string; error?: string; extra?: string }
export interface AskHandle {
  ask(text: string, about?: About): void
}
interface Exchange {
  id: string
  question: string
  pictures: AssistantPicture[]
  /** The query that it was about. */
  sql: string
  error: string
  extra: string
  answer: string
  /** Queries that were run to find the answer. */
  steps: AssistantStep[]
  /** The databases it went to, when there were several. */
  places: Also[]
  state: 'writing' | 'done' | 'failed'
  problem?: DbErrorInfo
}
interface Props {
  ref: Ref<AskHandle>
  /** Null when there is no connection to ask about. */
  connection: string | null
  database: string
  /** The statement at the cursor, or the selection. */
  current: () => string
  /** The result that is shown, with the query it came from. */
  result: { sql: string; set: ResultSet } | null
  connect: () => Promise<boolean>
  /** Puts a query in the editor, in place of `old` when that is still there. */
  onUse: (code: string, old: string) => void
  /** The same, and runs it. */
  onRun: (code: string, old: string) => void
  /** What the first questions are made up from, and what the names in an answer are checked against. */
  catalog: Catalog
  keys: DiagramKey[]
  onClose: () => void
}

export function AskPanel({ ref, connection, database, current, result, connect, onUse, onRun, catalog, keys, onClose }: Props): ReactElement {
  const [status, setStatus] = useState<AssistantStatus | null>(null)
  const [setup, setSetup] = useState(false)
  const [tooling, setTooling] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [wanted, setWanted] = useState<Also[]>(() => savedAlso(connection))
  useEffect(() => setWanted(savedAlso(connection)), [connection])
  const [servers, setServers] = useState(0)
  useEffect(() => { if (!tooling) void api.toolServers().then((all) => setServers(all.filter((s) => s.on).length), () => {}) }, [tooling])
  const [log, setLog] = useState<Exchange[]>([])
  const [text, setText] = useState('')
  const [pictures, setPictures] = useState<AssistantPicture[]>([])
  const picker = useRef<HTMLInputElement>(null)
  const take = (files: File[]): void => {
    if (!files.length) return
    void addPictures(pictures, files).then(({ all, left }) => { setPictures(all); if (left) toast(`${MOST_PICTURES} pictures can go along with a question.`, 'bad') }, (error: unknown) => toast(errorInfo(error).message, 'bad'))
  }
  /** The result whose rows go along. The next result has to be chosen again. */
  const [chosen, setChosen] = useState<ResultSet | null>(null)
  const rows = result && chosen === result.set ? result : null
  const waiting = useRef<Parameters<AskHandle['ask']> | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const engine = useApp((a) => a.profiles.find((p) => p.id === connection)?.engine)
  const writing = log.at(-1)?.state === 'writing' ? log.at(-1)! : null
  const change = (id: string, next: (e: Exchange) => Exchange): void => setLog((all) => all.map((e) => (e.id === id ? next(e) : e)))

  useEffect(() => { void api.assistant().then((s) => { setStatus(s); setSetup(!s.ready) }, (error) => toast(errorInfo(error).message, 'bad')) }, [])
  // The whole answer can overtake its last pieces. Text that comes late is in it already, but a step is not.
  useEffect(() => window.bridge.onAssistantText(({ id, text: piece, step }) => change(id, (e) => ({ ...e, answer: e.state === 'writing' ? e.answer + (piece ?? '') : e.answer, steps: step ? [...e.steps, step] : e.steps }))), [])
  const latest = useRef(writing)
  latest.current = writing
  useEffect(() => () => { if (latest.current) void api.stopAssistant(latest.current.id).catch(() => {}) }, [])
  // The answers of one database do not fit the next.
  useEffect(() => { if (latest.current) void api.stopAssistant(latest.current.id).catch(() => {}); setLog([]) }, [connection, database])
  useEffect(() => { list.current?.scrollTo({ top: list.current.scrollHeight }) }, [log])
  useEffect(() => { if (status && !setup) input.current?.focus() }, [setup, status === null])

  const explores = connection !== null && (status?.explores.includes(connection) ?? false)
  // One that is no longer allowed is left out.
  const also = explores ? wanted.filter((a) => status!.explores.includes(a.connection) && profileOf(a.connection)) : []
  const together = new Intl.ListFormat('en').format(also.map((a) => profileOf(a.connection)!.name))
  const send = async (question: string, about: About | undefined = rows ? { sql: rows.sql, extra: describeRows(rows.set) } : undefined, shown: AssistantPicture[] = []): Promise<void> => {
    if (!question.trim() || latest.current) return
    if (!connection) return toast('Choose a connection first.', 'bad')
    if (!status?.ready) { waiting.current = [question, about]; return setSetup(true) }
    const exchange: Exchange = { id: crypto.randomUUID(), question: question.trim(), pictures: shown, sql: about?.sql ?? current(), error: about?.error ?? '', extra: about?.extra ?? '', answer: '', steps: [], places: also.length ? [{ connection, database }, ...also] : [], state: 'writing' }
    latest.current = exchange
    // The newest pictures go along again, as many as fit, so that a second question can be about the same one.
    let room = MOST_PICTURES - shown.length
    const again = new Map(log.toReversed().map((e) => { const some = e.pictures.slice(0, Math.max(0, room)); room -= some.length; return [e.id, some] }))
    const turns: AssistantTurn[] = log.filter((e) => e.state === 'done' && e.answer).slice(-8).flatMap((e) => [{ role: 'user', text: e.question, ...(again.get(e.id)!.length ? { pictures: again.get(e.id)! } : {}) }, { role: 'assistant', text: e.answer }])
    setLog((all) => [...all, exchange])
    setText('')
    if (shown === pictures) setPictures([])
    try {
      if (!(await connect())) throw new Error('Connect to the database first.')
      const all: Also[] = []
      for (const a of also) {
        if (!(await open(a.connection))) throw new Error(`Connect to ${profileOf(a.connection)?.name ?? 'the other database'} first, or ask without it.`)
        all.push({ ...a, database: a.database || getState().connected[a.connection]?.database || '' })
      }
      const answer = await api.askAssistant(connection, { id: exchange.id, database, ...(all.length ? { also: all } : {}), turns: [...turns, { role: 'user', text: exchange.question, ...(shown.length ? { pictures: shown } : {}) }], sql: exchange.sql, error: exchange.error, extra: exchange.extra })
      change(exchange.id, (e) => ({ ...e, answer, state: 'done' }))
    } catch (error) {
      change(exchange.id, (e) => ({ ...e, state: 'failed', problem: errorInfo(error) }))
    }
  }
  useImperativeHandle(ref, () => ({ ask: (question, about) => { if (status) void send(question, about); else waiting.current = [question, about] } }))
  // A question that came before everything was ready.
  useEffect(() => {
    if (!status?.ready || setup || !waiting.current) return
    const [question, about] = waiting.current
    waiting.current = null
    void send(question, about)
  }, [status, setup])

  const ideas = useMemo(() => (engine && engine !== 'redis' ? firstQuestions(catalog.tables.filter((t) => !t.view), keys) : []), [catalog, keys, engine])
  const [teaching, setTeaching] = useState(false)
  const [words, setWords] = useState(0)
  useEffect(() => { if (connection) void api.meanings(connection).then((w) => setWords(w.length), () => setWords(0)) }, [connection])
  const side = useRef<HTMLElement>(null)
  const [width, setWidth] = useState(() => Number(localStorage.getItem('ask-width')) || 0)
  const resize = (): void => {
    const { right } = side.current!.getBoundingClientRect()
    const move = (e: PointerEvent): void => { const next = Math.round(Math.max(280, Math.min(900, right - e.clientX))); setWidth(next); localStorage.setItem('ask-width', String(next)) }
    const up = (): void => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const service = !status || status.service === 'other' ? 'your service' : status.service === 'ollama' ? 'Ollama' : SERVICES[status.service].name
  const allow = async (yes: boolean): Promise<void> => {
    if (!connection) return
    if (yes && !(await ask({
      title: 'Let Ask AI run queries here?', confirm: 'Allow', deliberate: true, width: 480,
      body: <><p>It can then look at your data to answer a question, on this connection only. Each query is shown with the answer and kept in History.</p><p>The rows those queries return are sent to {service}{status?.service === 'ollama' ? ', on the computer where it runs' : ''}. It decides by itself which tables to read.</p><p className="muted">Storelight refuses statements that change data. For a hard guarantee, connect with a database user that can only read.</p></>,
    }))) return
    try { setStatus(await api.setExploring(connection, yes)) } catch (error) { toast(errorInfo(error).message, 'bad') }
  }
  const quick = (label: string, question: string): ReactElement => (
    <button disabled={Boolean(writing)} onClick={() => { const sql = current(); if (sql) void send(question, { sql }); else toast('Write a query first.') }}>{label}</button>
  )
  return (
    <aside className="ask" aria-label="Ask AI" ref={side} style={width ? { '--ask': `${width}px` } as CSSProperties : undefined}>
      <div className="ask-grip" onPointerDown={resize} onDoubleClick={() => { setWidth(0); localStorage.removeItem('ask-width') }} />
      <header>
        <Icon name="spark" />
        <h3>Ask AI</h3>
        {status?.ready && !setup && <span className="muted small model" title={status.model}>{status.model}</span>}
        <span className="grow" />
        {log.length > 0 && !setup && <button className="quiet" onClick={() => { if (writing) void api.stopAssistant(writing.id); setLog([]) }}>Clear</button>}
        <button className="icon-button" aria-label="Set up the assistant" title="Set up" aria-pressed={setup} onClick={() => setSetup(!setup)}><Icon name="settings" /></button>
        <button className="icon-button" aria-label="Close the assistant" title="Close" onClick={onClose}><Icon name="close" size={13} /></button>
      </header>
      {!status ? null : setup ? <SetUp status={status} onSaved={(s) => { setStatus(s); setSetup(!s.ready) }} /> : (
        <>
          <div className="ask-log" ref={list}>
            {!log.length && (
              <div className="ask-start">
                <p>{also.length ? `Say what you want to know, and you get the answer from ${together} and this database together.` : 'Say what you want to know, and you get a query for this database. You decide if it runs.'}</p>
                <p className="muted small">With each question, {service} gets the names, types and comments of tables and columns, and the query at the cursor. “Fix with AI” adds the error from the server. {also.length ? `It also gets the names of ${together}, may run queries on all of them, and gets the rows of its answers.` : explores ? 'It may also run queries here, and gets the rows they return.' : 'Rows stay here unless you add them to a question.'}</p>
                {ideas.length > 0 && <div className="ask-ideas">{ideas.map((q) => <button key={q} onClick={() => void send(q)}>{q}</button>)}</div>}
              </div>
            )}
            {log.map((e) => <Answer key={e.id} engine={engine} catalog={catalog} exchange={e} onFix={(code, fixed) => setLog((all) => all.map((x) => (x.id === e.id ? { ...x, answer: x.answer.replace(code, () => fixed) } : x)))} onUse={(code) => onUse(code, e.sql)} onRun={(code) => onRun(code, e.sql)} onRetry={() => { setLog((all) => all.filter((x) => x.id !== e.id)); latest.current = null; void send(e.question, e, e.pictures) }} onSetUp={() => setSetup(true)} />)}
          </div>
          <div className="ask-quick">
            {quick('Explain query', 'Explain what this query does.')}
            {quick('Check it first', 'Check this statement before I run it. Say in one sentence what it does to the data, then name what could go wrong here: a condition that is missing or too wide, a join that repeats rows, empty values, locks on a large table, or something that cannot be undone. Only name what applies. If it is fine, say so.')}
            {quick('Make it faster', 'How can this query be made faster? Think of the way it is written and of the indexes there are.')}
          </div>
          {connection && <label className="check small ask-rows"><input type="checkbox" checked={explores} disabled={Boolean(writing)} onChange={(e) => void allow(e.target.checked)} />Let it run read-only queries here</label>}
          {connection && status && <div className="small ask-rows"><button className="link" disabled={Boolean(writing)} onClick={() => setChoosing(true)}>{also.length ? `Also asks ${together}` : 'Ask several databases at once…'}</button></div>}
          {choosing && connection && <AskTogetherDialog connection={connection} chosen={also} status={status} service={service} onClose={() => setChoosing(false)} onDone={(next, now) => { setWanted(next); saveAlso(connection, next); setStatus(now); setChoosing(false) }} />}
          <div className="small ask-rows"><button className="link" onClick={() => setTooling(true)}>{servers ? `Also uses ${servers} other MCP ${servers === 1 ? 'server' : 'servers'}` : 'Connect other tools…'}</button></div>
          {connection && <div className="small ask-rows"><button className="link" onClick={() => setTeaching(true)}>{words ? `Knows ${words} of your own words` : 'Teach it your own words…'}</button></div>}
          {teaching && connection && <MeaningsDialog connection={connection} service={service} onClose={() => setTeaching(false)} onSaved={(w) => { setWords(w.length); setTeaching(false); toast(w.length ? 'Ask AI knows your words from the next question on' : 'Saved') }} />}
          {tooling && <ToolsDialog service={service} onClose={() => setTooling(false)} />}
          {result && result.set.rows.length > 0 && (
            <label className="check small ask-rows"><input type="checkbox" checked={rows !== null} onChange={(e) => setChosen(e.target.checked ? result.set : null)} />
              Send {result.set.rows.length <= SENT_ROWS && !result.set.truncated ? 'the rows below the query' : `the first ${SENT_ROWS} rows`} too
            </label>
          )}
          {pictures.length > 0 && <div className="ask-pictures">{pictures.map((p, i) => <span key={i}><img src={urlOf(p)} alt={`Picture ${i + 1} for the question`} /><button className="icon-button" aria-label={`Leave picture ${i + 1} out`} title="Leave out" onClick={() => setPictures(pictures.filter((_x, n) => n !== i))}><Icon name="close" size={10} /></button></span>)}</div>}
          <form className="ask-form" onSubmit={(e) => { e.preventDefault(); void send(text, undefined, pictures) }}
            onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.stopPropagation() } }} onDrop={(e) => { const files = pictureFiles(e.dataTransfer); if (files.length) { e.preventDefault(); e.stopPropagation(); take(files) } }}>
            <textarea ref={input} aria-label="Your question" rows={3} value={text} placeholder={rows ? 'What stands out in these rows?' : 'Customers who ordered twice this month'} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(text, undefined, pictures) } }}
              onPaste={(e) => { const files = pictureFiles(e.clipboardData); if (files.length && !e.clipboardData.getData('text')) { e.preventDefault(); take(files) } }} />
            <input ref={picker} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={(e) => { take([...(e.target.files ?? [])]); e.target.value = '' }} />
            <button type="button" className="icon-button" aria-label="Add a picture" title="Add a picture, or paste one" onClick={() => picker.current?.click()}><Icon name="picture" /></button>
            {writing ? <button type="button" className="stop" onClick={() => void api.stopAssistant(writing.id)}><Icon name="stop" />Stop</button> : <button className="primary" disabled={!text.trim()}>Ask</button>}
          </form>
        </>
      )}
    </aside>
  )
}

function Answer({ exchange: e, engine, catalog, onFix, onUse, onRun, onRetry, onSetUp }: { exchange: Exchange; engine: Engine | undefined; catalog: Catalog; onFix: (code: string, fixed: string) => void; onUse: (code: string) => void; onRun: (code: string) => void; onRetry: () => void; onSetUp: () => void }): ReactElement {
  const parts = readAnswer(e.answer)
  const ran = e.steps.filter((s) => !s.error && !s.tool).length
  const used = e.steps.filter((s) => !s.error && s.tool).length
  const failed = e.steps.filter((s) => s.error).length
  return (
    <article>
      <p className="ask-question">{e.question}{e.pictures.length > 0 && <span className="ask-pictures">{e.pictures.map((p, i) => <img key={i} src={urlOf(p)} alt={`Picture ${i + 1} of the question`} />)}</span>}</p>
      <div className="ask-answer" aria-live="polite" aria-busy={e.state === 'writing'}>
        {e.steps.length > 0 && (
          <details className="ask-steps">
            <summary>{[ran || (!used && !failed) ? `Ran ${ran} ${ran === 1 ? 'query' : 'queries'}` : '', used ? `${ran ? 'used' : 'Used'} a tool ${used === 1 ? 'once' : `${used} times`}` : '', failed ? `${ran || used ? 'and ' : ''}${failed} refused or failed` : ''].filter(Boolean).join(', ')}</summary>
            {e.steps.map((s, i) => <div key={i}>{s.on && <p className="small">{s.on}</p>}{s.tool && <p className="small">{s.tool}</p>}{s.sql && <code className="block">{s.sql}</code>}<p className={s.error ? 'bad small' : 'muted small'}>{s.error ?? (s.tool ? 'Done' : `${formatCount(s.rows)} ${s.rows === 1 ? 'row' : 'rows'} ${s.kept ? 'read, and kept on this computer' : 'sent'}`)}</p></div>)}
          </details>
        )}
        {parts.map((part, i) => {
          if (part.type === 'text') return <p key={i}>{inline(part.text)}</p>
          const other = part.place && part.place > 1 ? e.places[part.place - 1] : undefined
          const owner = other && profileOf(other.connection)
          const ready = e.state !== 'writing' || i < parts.length - 1
          return (
            <div key={i} className="ask-code">
              <Sql className="block tall" engine={owner ? owner.engine : engine} text={part.text} />
              {ready && !owner && <Doubts code={part.text} engine={engine} catalog={catalog} onFix={(fixed) => onFix(part.text, fixed)} />}
              {ready && (
                <div>
                  {owner ? <button onClick={() => newQuery({ connectionId: other.connection, sql: part.text, ...(other.database ? { database: other.database } : {}) })}>Open in {owner.name}</button> : <>
                    <button onClick={() => onRun(part.text)}><Icon name="play" size={12} />Run it</button>
                    <button onClick={() => onUse(part.text)}>Put in editor</button>
                  </>}
                  <button className="icon-button" aria-label="Copy query" title="Copy" onClick={() => { void api.copy(part.text); toast('Copied') }}><Icon name="copy" /></button>
                </div>
              )}
            </div>
          )
        })}
        {e.state === 'writing' && !e.answer && <p className="muted ask-wait" role="status"><span className="spinner" />Thinking</p>}
        {e.state === 'done' && !e.answer && <p className="muted">Stopped.</p>}
        {e.problem && (
          <div className="ask-problem" role="alert">
            <p className="bad">{e.problem.message}</p>
            {e.problem.detail && <p className="muted small">{e.problem.detail}</p>}
            <button onClick={e.problem.code === 'AI_KEY' ? onSetUp : onRetry}>{e.problem.code === 'AI_KEY' ? 'Enter another key' : e.problem.code === 'KEYCHAIN' ? 'Ask the keychain again' : 'Try again'}</button>
            {e.problem.code === 'KEYCHAIN' && <button onClick={onSetUp}>Enter another key</button>}
          </div>
        )}
      </div>
    </article>
  )
}

/** Names in a suggested query that the database does not have. */
function Doubts({ code, engine, catalog, onFix }: { code: string; engine: Engine | undefined; catalog: Catalog; onFix: (fixed: string) => void }): ReactElement | null {
  const checks = useApp((s) => s.settings.checkNames)
  const found = useMemo(() => (checks && engine ? unknownNames(code, engine, catalog) : []), [checks, code, engine, catalog])
  if (!found.length) return null
  return (
    <ul className="ask-doubts" role="note">
      {found.slice(0, 5).map((n) => (
        <li key={n.from}><span>{n.message}</span>{n.instead && <button className="link" onClick={() => onFix(code.slice(0, n.from) + n.instead + code.slice(n.to))}>Change to {n.instead}</button>}</li>
      ))}
    </ul>
  )
}

/** The little markup that answers use inside a paragraph. */
export function inline(text: string): ReactElement[] {
  return text.replace(/^#{1,4} +/gm, '').split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\))/).map((piece, i) => {
    const link = i % 2 && piece.startsWith('[') ? /^\[(.+)\]\((.+)\)$/.exec(piece) : null
    return <Fragment key={i}>{i % 2 === 0 ? piece : link ? <span className="linked" title={link[2]}>{link[1]}</span> : piece.startsWith('`') ? <code>{piece.slice(1, -1)}</code> : <strong>{piece.slice(2, -2)}</strong>}</Fragment>
  })
}

export function SetUp({ status, onSaved }: { status: AssistantStatus; onSaved: (status: AssistantStatus) => void }): ReactElement {
  const [service, setService] = useState<AssistantService>(status.service)
  const [url, setUrl] = useState(status.url)
  const [model, setModel] = useState(status.model || SERVICES[status.service].model)
  const [key, setKey] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const about = SERVICES[service]
  const saved = status.hasKey && service === status.service && url === status.url
  const pick = (next: AssistantService): void => {
    setService(next)
    setUrl(next === status.service ? status.url : '')
    setModel((next === status.service && status.model) || SERVICES[next].model)
    setKey('')
    setModels([])
    setProblem(null)
  }
  const save = async (): Promise<void> => {
    if (about.key === 'needed' && !key.trim() && !saved) return setProblem('Enter your API key first.')
    setBusy(true)
    setProblem(null)
    try {
      const settings: AssistantSettings = { service, url, model: model.trim() }
      // This also shows whether the key and the address work. Not every service can list its models.
      const found = await api.assistantModels(settings, key).catch((error: unknown) => { if (service === 'other' && settings.model) return []; throw error })
      setModels(found)
      if (!settings.model && found.length === 1) settings.model = found[0]!
      if (!settings.model) return setProblem(found.length ? 'Choose a model from the list.' : service === 'ollama' ? 'Ollama has no models yet. Get one first, for example with: ollama pull qwen3-coder' : 'Enter the name of a model.')
      onSaved(await api.saveAssistant(settings, key))
    } catch (error) {
      setProblem(errorInfo(error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="ask-setup" onSubmit={(e) => { e.preventDefault(); void save() }}>
      <p>Get help with queries from an AI service that you choose. You use your own account there, and nothing is sent before you ask something.</p>
      <label className="field"><span>Service</span>
        <select value={service} onChange={(e) => pick(e.target.value as AssistantService)}>{Object.entries(SERVICES).map(([id, s]) => <option key={id} value={id}>{s.name}</option>)}</select>
      </label>
      {(service === 'ollama' || service === 'other') && <label className="field"><span>Address</span><input value={url} placeholder={about.url || 'https://example.com/v1'} spellCheck={false} onChange={(e) => setUrl(e.target.value)} /></label>}
      {about.key !== 'none' && (
        <label className="field"><span>API key{about.key === 'maybe' ? ', if it needs one' : ''}</span>
          <input type="password" autoComplete="off" value={key} placeholder={saved ? 'Saved. Type to replace it' : ''} onChange={(e) => setKey(e.target.value)} />
        </label>
      )}
      {service === 'claude' && <p className="muted small">Make a key at platform.claude.com, under API keys.</p>}
      {service === 'openai' && <p className="muted small">Make a key at platform.openai.com, under API keys.</p>}
      <label className="field"><span>Model</span>
        {models.length ? <select value={model} onChange={(e) => setModel(e.target.value)}>{!models.includes(model) && <option value={model}>{model || 'Choose a model'}</option>}{models.map((m) => <option key={m}>{m}</option>)}</select>
          : <input value={model} placeholder="Leave empty to choose from a list" spellCheck={false} onChange={(e) => setModel(e.target.value)} />}
      </label>
      {problem && <p className="outcome" role="alert">{problem}</p>}
      <div className="ask-actions">
        <button className="primary" disabled={busy}>{busy ? 'Checking' : 'Save'}</button>
        {status.ready && <button type="button" onClick={() => onSaved(status)}>Cancel</button>}
        <span className="grow" />
        {(status.ready || status.hasKey) && <button type="button" className="quiet" onClick={() => void api.forgetAssistant().then((s) => { onSaved(s); setKey(''); pick('claude') }, (error) => setProblem(errorInfo(error).message))}>Forget all this</button>}
      </div>
      {about.key !== 'none' && <p className="muted small">The key is kept {SAVED_IN}, or only until you quit if there is no place to encrypt it.</p>}
    </form>
  )
}
