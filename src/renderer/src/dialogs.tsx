import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { Icon, type IconName } from './icons'
import { errorInfo } from './request'

export function Modal({ title, onClose, children, footer, width = 480, bare = false }: {
  title: string
  /** Leaves out the visible title. */
  bare?: boolean
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number
}): ReactElement {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    if (dialog.open) return
    const chosen = document.activeElement
    dialog.showModal()
    // The browser would pick the Close button, as the first one there is. Typing or Enter should do what the dialog is for.
    if (chosen instanceof HTMLElement && dialog.contains(chosen)) chosen.focus()
    else if (document.activeElement?.matches('.modal > header button')) (dialog.querySelector<HTMLElement>('[data-first]') ?? dialog.querySelector<HTMLElement>('.modal-body input:not([type=checkbox], [type=radio], :disabled)') ?? dialog.querySelector<HTMLElement>(':is(footer, .nothing) .primary:not(:disabled, [data-deliberate])') ?? dialog).focus()
  }, [])
  // Closed while it is still in the page, so that focus goes back to where it was.
  useLayoutEffect(() => {
    const dialog = ref.current!
    return () => dialog.close()
  }, [])
  return (
    <dialog ref={ref} tabIndex={-1} className={bare ? 'modal bare' : 'modal'} style={{ width }} aria-label={title} onPointerDown={(e) => { if (bare && e.target === e.currentTarget) onClose() }} onCancel={(e) => { e.preventDefault(); onClose() }}>
      {!bare && (
        <header>
          <h2>{title}</h2>
          <button className="icon-button" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
        </header>
      )}
      <div className="modal-body">{children}</div>
      {footer && <footer>{footer}</footer>}
    </dialog>
  )
}

/** What an empty list shows: what belongs here, and the button that puts the first one in it. */
export function Nothing({ icon, children, action }: { icon: IconName; children: ReactNode; action?: ReactNode }): ReactElement {
  return <div className="nothing"><span className="nothing-icon"><Icon name={icon} size={26} /></span>{children}{action}</div>
}

export interface Question {
  title: string
  body?: ReactNode
  confirm: string
  dismiss?: string
  /** A second way to go on. The answer then has `other`. */
  other?: string
  danger?: boolean
  /** Enter does not agree by itself. For questions about trust, and those that appear while someone types. */
  deliberate?: boolean
  /** The person must type this before they can continue. */
  typeToConfirm?: string
  input?: { label: string; password?: boolean; checkbox?: string; value?: string }
  width?: number
  /** Closes the dialog as if it were dismissed. */
  signal?: AbortSignal
}
export interface Answer {
  text: string
  checked: boolean
  other?: true
}

/** Runs `work` again for as long as the person wants to be asked by the keychain once more. Null when they do not, or take the other way. */
export async function withKeychain<T>(work: () => Promise<T>, other?: { label: string; run: () => Promise<boolean> }): Promise<{ value: T } | null> {
  for (;;) {
    try { return { value: await work() } } catch (error) {
      if (errorInfo(error).code !== 'KEYCHAIN') throw error
      const answer = await ask({
        title: 'Storelight needs the keychain', confirm: 'Ask me again', ...(other ? { other: other.label } : {}),
        body: <><p>Passwords are saved in the keychain, and it did not let Storelight in.</p><p className="muted">Your computer will ask you once more.{window.bridge.platform === 'darwin' && <> With <strong>Always Allow</strong> it will not ask the next time.</>}</p></>,
      })
      if (!answer || (answer.other && !(await other!.run()))) return null
    }
  }
}

let open: { question: Question; resolve: (answer: Answer | null) => void; id: number }[] = []
let nextId = 0
const listeners = new Set<() => void>()
const changed = (next: typeof open): void => {
  open = next
  for (const l of listeners) l()
}

/** Shows a dialog and resolves with the answer, or null when it is dismissed. */
export function ask(question: Question): Promise<Answer | null> {
  return new Promise((resolve) => {
    if (question.signal?.aborted) return resolve(null)
    const id = nextId++
    changed([...open, { question, resolve, id }])
    question.signal?.addEventListener('abort', () => {
      if (!open.some((q) => q.id === id)) return
      changed(open.filter((q) => q.id !== id))
      resolve(null)
    })
  })
}

export function Questions(): ReactElement | null {
  const all = useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l) }, () => open)
  const current = all[0]
  if (!current) return null
  const finish = (answer: Answer | null): void => {
    changed(open.filter((q) => q.id !== current.id))
    current.resolve(answer)
  }
  return <QuestionDialog key={current.id} question={current.question} finish={finish} />
}

function QuestionDialog({ question: q, finish }: { question: Question; finish: (a: Answer | null) => void }): ReactElement {
  const [text, setText] = useState(q.input?.value ?? '')
  const [checked, setChecked] = useState(true)
  const blocked = q.typeToConfirm !== undefined && text !== q.typeToConfirm
  const submit = (): void => { if (!blocked) finish({ text, checked }) }
  const enter = (e: KeyboardEvent): void => {
    if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return
    // Focus goes back to the editor at once, which would otherwise take this Enter for a new line.
    e.preventDefault()
    submit()
  }
  return (
    <Modal title={q.title} width={q.width ?? 440} onClose={() => finish(null)} footer={
      <>
        <button onClick={() => finish(null)}>{q.dismiss ?? 'Cancel'}</button>
        {q.other && <button onClick={() => finish({ text, checked, other: true })}>{q.other}</button>}
        <button className={q.danger ? 'danger' : 'primary'} disabled={blocked} onClick={submit} data-deliberate={q.deliberate || undefined}>{q.confirm}</button>
      </>
    }>
      <div className="question" onKeyDown={enter}>{q.body}</div>
      {q.typeToConfirm !== undefined && (
        <label className="field">
          <span>Type <strong>{q.typeToConfirm}</strong> to continue</span>
          <input autoFocus value={text} onChange={(e) => setText(e.target.value)} onKeyDown={enter} />
        </label>
      )}
      {q.input && (
        <>
          <label className="field">
            <span>{q.input.label}</span>
            <input autoFocus type={q.input.password ? 'password' : 'text'} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={enter} />
          </label>
          {q.input.checkbox && (
            <label className="check"><input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />{q.input.checkbox}</label>
          )}
        </>
      )}
    </Modal>
  )
}
