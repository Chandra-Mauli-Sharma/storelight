import { autocompletion, closeCompletion, closeBrackets, closeBracketsKeymap, completionKeymap, completionStatus, startCompletion } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, codeFolding, foldGutter, foldKeymap, foldService, HighlightStyle, indentOnInput, matchBrackets, syntaxHighlighting } from '@codemirror/language'
import { linter } from '@codemirror/lint'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState, Prec } from '@codemirror/state'
import { Decoration, drawSelection, EditorView, WidgetType, crosshairCursor, highlightActiveLine, highlightActiveLineGutter, keymap, rectangularSelection, lineNumbers, hoverTooltip, placeholder, showPanel } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { getCM, Vim, vim } from '@replit/codemirror-vim'
import { useEffect, useImperativeHandle, useRef, type ReactElement, type Ref } from 'react'
import { commentAt } from '../../shared/assistant'
import { nameAt, unknownNames } from '../../shared/names'
import { renameAt } from '../../shared/rename'
import { reviewSql } from '../../shared/review'
import type { Engine } from '../../shared/types'
import { sendCommand } from './commands'
import { sqlLanguage, type Known } from './dialects'
import { firestoreLanguage } from './firestoreEditor'
import { mongoLanguage } from './mongoEditor'
import { cypherLanguage } from './cypherEditor'
import { elasticLanguage } from './elasticEditor'
import { redisLanguage } from './redisEditor'
import { commandFor, pressed } from '../../shared/keys'
import { keysText } from './shortcuts'
import { snippetSource } from './snippets'
import { getState, toast, useApp } from './state'

/** The line that shows the mode of Vim. The one that comes with it needs the editor to have been made with Vim. */
const vimLine = showPanel.of((view) => {
  const dom = document.createElement('div')
  dom.className = 'cm-vim-panel'
  queueMicrotask(() => {
    const cm = getCM(view)
    if (!cm) return
    cm.state.statusbar = dom
    cm.state.vimPlugin.updateStatus()
  })
  return { dom }
})
const vimMode = [vim(), vimLine]
Vim.defineEx('write', 'w', () => sendCommand('save-file'))
Vim.defineEx('quit', 'q', () => sendCommand('close-tab'))
Vim.defineEx('run', 'run', () => sendCommand('run'))
Vim.defineEx('format', 'format', () => sendCommand('format'))

/** A part in brackets that goes on over several lines can be folded, such as the query of a WITH. */
function foldable(state: EditorState, start: number, end: number): { from: number; to: number } | null {
  const line = state.sliceDoc(start, end)
  for (let i = line.length - 1; i >= 0; i--) {
    if (!'([{'.includes(line[i]!)) continue
    const match = matchBrackets(state, start + i, 1)
    if (match?.matched && match.end && match.end.from > end) return { from: start + i + 1, to: match.end.from }
  }
  return null
}
function foldMark(open: boolean): HTMLElement {
  const mark = document.createElement('span')
  mark.className = 'fold-mark'
  mark.dataset['open'] = String(open)
  mark.title = open ? 'Fold' : 'Unfold'
  return mark
}

export interface EditorHandle {
  text(): string
  /** The selected text and where it starts, or null when nothing is selected. */
  selection(): { text: string; start: number } | null
  cursor(): number
  replace(text: string): void
  /** Puts text in place of a part, and selects it. */
  put(text: string, from: number, to: number): void
  reveal(offset: number): void
  focus(): void
  /** Takes away the suggestions, also those that are still on their way. */
  quiet(): void
  /** Selects every place of the name at the cursor, so that typing changes them all. */
  rename(): void
}

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword], color: 'var(--sql-keyword)', fontWeight: '550' },
  { tag: [t.string, t.special(t.string)], color: 'var(--sql-string)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--sql-number)' },
  { tag: [t.lineComment, t.blockComment], color: 'var(--sql-comment)', fontStyle: 'italic' },
  { tag: [t.typeName, t.standard(t.name)], color: 'var(--sql-type)' },
])

/** Offers, after a comment at the cursor, to write the query that it asks for. */
class Offer extends WidgetType {
  constructor(readonly change: boolean) { super() }
  override eq(other: Offer): boolean { return other.change === this.change }
  override ignoreEvent(): boolean { return true }
  override toDOM(): HTMLElement {
    const button = document.createElement('button')
    button.className = 'offer'
    button.tabIndex = -1
    button.textContent = `${this.change ? 'Change it' : 'Write it'} with AI  ${keysText('write-query')}`
    button.onpointerdown = (e) => { e.preventDefault(); sendCommand('write-query') }
    return button
  }
}
const offer = (engine: Engine) => EditorView.decorations.compute(['doc', 'selection'], (state) => {
  const { head, empty } = state.selection.main
  const task = empty && state.doc.length < 200_000 ? commentAt(state.doc.toString(), engine, head) : null
  // One or two words are most likely the start of a comment, or just a note.
  if (!task || task.words.split(' ').length < 3) return Decoration.none
  return Decoration.set([Decoration.widget({ widget: new Offer(task.old !== ''), side: 1 }).range(task.to)])
})

/** Marks the tables and columns that the database does not have, and likely mistakes, once typing has paused. */
const check = (engine: Engine, { catalog }: Known) => linter(({ state }) => [...unknownNames(state.doc.toString(), engine, catalog, state.selection.main.head).map(({ from, to, message, instead }) => ({
  from, to, message, severity: 'warning' as const,
  ...(instead === undefined ? {} : { actions: [{ name: `Change to ${instead}`, apply: (view: EditorView, start: number, end: number) => view.dispatch({ changes: { from: start, to: end, insert: instead }, userEvent: 'input.complete' }) }] }),
})), ...reviewSql(state.doc.toString(), engine, catalog).filter((f) => f.level === 'wrong' && !(state.selection.main.head >= f.from && state.selection.main.head <= f.to)).map(({ from, to, title, why, fix }) => ({
  from, to, message: `${title}. ${why}`, severity: 'warning' as const,
  // Where it stands now is what the editor gives, so the change moves along with it.
  ...(fix ? { actions: [{ name: fix.name, apply: (view: EditorView, start: number) => view.dispatch({ changes: { from: start + fix.from - from, to: start + fix.to - from, insert: fix.text }, userEvent: 'input.complete' }) }] } : {}),
}))], { delay: 600 })

const LISTED = 14
/** Shows what a table holds, or the type of a column, below the pointer. */
const explain = (engine: Engine, { catalog }: Known, canOpen: boolean) => hoverTooltip((view, pos) => {
  if (view.state.doc.length > 100_000) return null
  const found = nameAt(view.state.doc.toString(), pos, engine, catalog)
  if (!found) return null
  return {
    pos: found.from, end: found.to, above: true,
    create: () => {
      const dom = document.createElement('div')
      dom.className = 'about-name'
      const add = (to: HTMLElement, tag: string, text: string): HTMLElement => { const el = document.createElement(tag); el.textContent = text; to.append(el); return el }
      const { table, column } = found
      add(add(dom, 'header', ''), 'b', column ? column.name : table.name)
      add(dom.firstElementChild as HTMLElement, 'span', column ? (column.type ?? '') : `${table.view ? 'view' : 'table'}, ${table.columns.length} column${table.columns.length === 1 ? '' : 's'}`)
      if (column) add(dom, 'footer', `in ${table.name}`)
      else {
        const list = add(dom, 'dl', '')
        for (const c of table.columns.slice(0, LISTED)) { add(list, 'dt', c.name); add(list, 'dd', c.type ?? '') }
        const more = table.columns.length - LISTED
        const notes = [...(more > 0 ? [`and ${more} more`] : []), ...(canOpen ? [`${window.bridge.platform === 'darwin' ? '⌘' : 'Ctrl'}-click opens it`] : [])]
        if (notes.length) add(dom, 'footer', notes.join('. '))
      }
      return { dom }
    },
  }
}, { hoverTime: 450 })

const language = (engine: Engine, schema: Record<string, string[]>, known: Known) => (engine === 'mongodb' ? mongoLanguage(schema) : engine === 'firestore' ? firestoreLanguage(schema) : engine === 'redis' ? redisLanguage(schema) : engine === 'neo4j' ? cypherLanguage(schema) : engine === 'elastic' || engine === 'couch' || engine === 'qdrant' ? elasticLanguage(schema, engine) : sqlLanguage(engine, known))

export function Editor({ initial, engine, schema, known, fontSize, wrap, offers, checks, still = false, onOpen, onChange, ref }: {
  initial: string
  engine: Engine
  schema: Record<string, string[]>
  known: Known
  fontSize: number
  wrap: boolean
  /** Whether AI is there to write a query from a comment. */
  offers: boolean
  /** Whether names that the database does not have are marked. */
  checks: boolean
  /** Leaves the cursor where it is, instead of taking it at first. */
  still?: boolean
  /** Opens a table that was clicked with ⌘ or Ctrl. */
  onOpen?: (schema: string, table: string) => void
  onChange: (text: string) => void
  ref: Ref<EditorHandle>
}): ReactElement {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const lang = useRef(new Compartment())
  const wrapping = useRef(new Compartment())
  const offering = useRef(new Compartment())
  const helping = useRef(new Compartment())
  const vimming = useRef(new Compartment())
  const vimKeys = useApp((s) => s.settings.vim)
  const help = () => [...(checks ? [check(engine, known)] : []), explain(engine, known, !!onOpen)]
  /** When the last letter was typed, or 0 once something else happened. */
  const typed = useRef(0)
  const changed = useRef(onChange)
  changed.current = onChange
  const open = useRef<(at: number) => boolean>(() => false)
  open.current = (at) => {
    const found = onOpen && view.current ? nameAt(view.current.state.doc.toString(), at, engine, known.catalog) : null
    if (!found) return false
    onOpen!(found.table.schema, found.table.name)
    return true
  }

  const rename = useRef(() => {})
  rename.current = () => {
    const editor = view.current!
    const at = editor.state.selection.main.head
    const found = renameAt(editor.state.doc.toString(), at, engine, known.catalog)
    if ('problem' in found) return toast(found.problem)
    const here = found.places.findIndex((p) => p.from <= at && at <= p.to)
    editor.focus()
    editor.dispatch({ selection: EditorSelection.create(found.places.map((p) => EditorSelection.range(p.from, p.to)), here) })
    toast(found.places.length === 1 ? `Type the new name of ${found.name}. It is used once.` : `Type the new name of ${found.name}. All ${found.places.length} places change.`)
  }

  useEffect(() => {
    // The editor knows a source by its identity, so it must stay the same one.
    const snippets = [{ autocomplete: snippetSource(engine) }]
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: initial,
        extensions: [
          EditorState.allowMultipleSelections.of(true), rectangularSelection(), crosshairCursor(), lineNumbers(), foldGutter({ markerDOM: foldMark }), codeFolding({ placeholderText: '…' }), foldService.of(foldable), highlightActiveLineGutter(), highlightActiveLine(), history(), drawSelection(), indentOnInput(), bracketMatching(), closeBrackets(),
          autocompletion({ activateOnTyping: true }), highlightSelectionMatches(), search({ top: true }), syntaxHighlighting(highlight), placeholder(engine === 'mongodb' ? 'Write a command here, such as db.orders.find({ status: "paid" })' : engine === 'firestore' ? 'Write a command here, such as db.collection("orders").where("status", "==", "paid").limit(20).get()' : engine === 'redis' ? 'Write a command on each line, such as HGETALL user:42' : engine === 'elastic' ? 'Write a request here, such as GET /orders/_search with its body below, or SQL' : engine === 'dynamo' ? `Write PartiQL here, such as SELECT * FROM "orders" WHERE "customer" = 'Asha', or an operation such as DescribeTable { "TableName": "orders" }` : engine === 'cosmos' ? 'Write a query here, such as SELECT * FROM orders c WHERE c.total > 100' : engine === 'neo4j' ? 'Write Cypher here, such as MATCH (n) RETURN n LIMIT 25' : engine === 'kafka' ? 'Write a query here, such as SELECT * FROM orders WHERE value.total > 100 LIMIT 20' : engine === 'qdrant' ? 'Write a request here, such as POST /collections/products/points/scroll with its body below' : engine === 'couch' ? 'Write a request here, such as POST /orders/_find with its body below' : engine === 'influx' ? 'Write InfluxQL here, such as SELECT mean(value) FROM temp WHERE time > now() - 1h GROUP BY time(5m)' : engine === 'cassandra' ? 'Write CQL here' : 'Write SQL here'),
          EditorView.contentAttributes.of({ 'aria-label': 'SQL editor' }),
          Prec.highest(EditorView.domEventHandlers({
            // The menu never sees a key that the editor handles, so these are sent on by hand.
            keydown: (e, v) => {
              const mac = window.bridge.platform === 'darwin'
              const { keys: custom, vim: vimOn } = getState().settings
              // Otherwise it would take Escape twice to leave the insert mode while suggestions are shown.
              if (vimOn && e.key === 'Escape') closeCompletion(v)
              const keys = pressed(e, mac)
              const command = keys && commandFor(keys, custom, mac)
              if (!command || (custom[command] === undefined && !['run', 'run-all', 'ask-ai', 'write-query'].includes(command))) return false
              closeCompletion(v)
              sendCommand(command)
              return true
            },
          })),
          // These have to come before the usual keys.
          vimming.current.of(vimKeys ? vimMode : []),
          keymap.of([
            { key: 'F2', run: () => { rename.current(); return true } }, ...foldKeymap,
            ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, indentWithTab,
          ]),
          EditorState.languageData.of(() => snippets),
          offering.current.of(offers ? offer(engine) : []),
          helping.current.of(help()),
          lang.current.of(language(engine, schema, known)),
          wrapping.current.of(wrap ? EditorView.lineWrapping : []),
          EditorView.domEventHandlers({
            keydown: (e) => { if (e.key === 'Escape') typed.current = 0 },
            mousedown: (e, v) => {
              if (e.button !== 0 || !(window.bridge.platform === 'darwin' ? e.metaKey : e.ctrlKey)) return false
              const at = v.posAtCoords({ x: e.clientX, y: e.clientY })
              return at !== null && open.current(at)
            },
          }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) changed.current(u.state.doc.toString())
            if (u.docChanged || u.selectionSet) typed.current = u.transactions.some((t) => t.isUserEvent('input.type')) ? Date.now() : 0
          }),
        ],
      }),
    })
    view.current = editor
    if (!still) editor.focus()
    return () => editor.destroy()
  }, [])

  useEffect(() => {
    const editor = view.current
    if (!editor) return
    editor.dispatch({ effects: lang.current.reconfigure(language(engine, schema, known)) })
    // The names of a large or far database can arrive after the first word was typed, which would then get no suggestions.
    const { head } = editor.state.selection.main
    if (Date.now() - typed.current < 15_000 && completionStatus(editor.state) === null && /[\w$.]/.test(editor.state.sliceDoc(head - 1, head))) startCompletion(editor)
  }, [engine, schema, known])
  useEffect(() => { view.current?.dispatch({ effects: helping.current.reconfigure(help()) }) }, [engine, known, checks])
  useEffect(() => { view.current?.dispatch({ effects: vimming.current.reconfigure(vimKeys ? vimMode : []) }) }, [vimKeys])
  useEffect(() => { view.current?.dispatch({ effects: wrapping.current.reconfigure(wrap ? EditorView.lineWrapping : []) }) }, [wrap])

  useEffect(() => { view.current?.dispatch({ effects: offering.current.reconfigure(offers ? offer(engine) : []) }) }, [offers, engine])

  useImperativeHandle(ref, () => ({
    text: () => view.current!.state.doc.toString(),
    selection: () => {
      const { from, to } = view.current!.state.selection.main
      return from === to ? null : { text: view.current!.state.sliceDoc(from, to), start: from }
    },
    cursor: () => view.current!.state.selection.main.head,
    replace: (text) => view.current!.dispatch({ changes: { from: 0, to: view.current!.state.doc.length, insert: text } }),
    put: (text, from, to) => {
      view.current!.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from, head: from + text.length }, scrollIntoView: true })
      view.current!.focus()
    },
    reveal: (offset) => {
      const at = Math.min(offset, view.current!.state.doc.length)
      view.current!.dispatch({ selection: { anchor: at }, scrollIntoView: true })
      view.current!.focus()
    },
    focus: () => view.current?.focus(),
    rename: () => rename.current(),
    quiet: () => { if (view.current) closeCompletion(view.current) },
  }), [])

  return <div className="editor" ref={host} style={{ fontSize }} />
}
