import { autocompletion, closeCompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { MSSQL, MySQL, PostgreSQL, sql, SQLDialect, SQLite } from '@codemirror/lang-sql'
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { useEffect, useImperativeHandle, useRef, type ReactElement, type Ref } from 'react'
import type { Engine } from '../../shared/types'
import { sendCommand } from './commands'
import { mongoLanguage } from './mongoEditor'
import { redisLanguage } from './redisEditor'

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
}

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword], color: 'var(--sql-keyword)', fontWeight: '550' },
  { tag: [t.string, t.special(t.string)], color: 'var(--sql-string)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--sql-number)' },
  { tag: [t.lineComment, t.blockComment], color: 'var(--sql-comment)', fontStyle: 'italic' },
  { tag: [t.typeName, t.standard(t.name)], color: 'var(--sql-type)' },
])

const ClickHouse = SQLDialect.define({
  keywords: 'add after alias all alter and anti any array as asc asof attach between by case check cluster codec column comment constraint create cross cube database databases deduplicate default delete desc describe detach dictionary distinct drop else end engine ephemeral except exchange exists explain extract false fill final first following for format from full function global grant group having if ilike in index inner insert interpolate intersect interval into is join key kill last left like limit live materialize materialized modify not null nulls offset on optimize or order outer over partition paste policy populate preceding prewhere primary projection qualify query range rename replace revoke right rollup row rows sample select semi set settings show step system table tables temporary then ties to totals true truncate ttl type unbounded union update use using values view when where window with',
  types: 'Array Bool Date Date32 DateTime DateTime64 Decimal Dynamic Enum8 Enum16 FixedString Float32 Float64 Int8 Int16 Int32 Int64 Int128 Int256 IPv4 IPv6 JSON LowCardinality Map Nested Nullable String Tuple UInt8 UInt16 UInt32 UInt64 UInt128 UInt256 UUID Variant',
  backslashEscapes: true, doubleQuotedStrings: false, identifierQuotes: '`"', hashComments: true, slashComments: false, doubleDollarQuotedStrings: true, caseInsensitiveIdentifiers: false,
})

const language = (engine: Engine, schema: Record<string, string[]>) => (engine === 'mongodb' ? mongoLanguage(schema) : engine === 'redis' ? redisLanguage(schema) :
  sql({ dialect: { mysql: MySQL, postgres: PostgreSQL, sqlite: SQLite, mssql: MSSQL, clickhouse: ClickHouse }[engine], schema, upperCaseKeywords: true }))

export function Editor({ initial, engine, schema, fontSize, wrap, onChange, ref }: {
  initial: string
  engine: Engine
  schema: Record<string, string[]>
  fontSize: number
  wrap: boolean
  onChange: (text: string) => void
  ref: Ref<EditorHandle>
}): ReactElement {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const lang = useRef(new Compartment())
  const wrapping = useRef(new Compartment())
  const changed = useRef(onChange)
  changed.current = onChange

  useEffect(() => {
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: initial,
        extensions: [
          lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), history(), drawSelection(), indentOnInput(), bracketMatching(), closeBrackets(),
          autocompletion({ activateOnTyping: true }), highlightSelectionMatches(), search({ top: true }), syntaxHighlighting(highlight), placeholder(engine === 'mongodb' ? 'Write a command here, such as db.orders.find({ status: "paid" })' : engine === 'redis' ? 'Write a command on each line, such as HGETALL user:42' : 'Write SQL here'),
          EditorView.contentAttributes.of({ 'aria-label': 'SQL editor' }),
          keymap.of([
            // The menu never sees a key that the editor handles, so these are sent on by hand.
            { key: 'Mod-i', run: () => (sendCommand('ask-ai'), true) },
            { key: 'Mod-Enter', run: (v) => (closeCompletion(v), sendCommand('run'), true), shift: (v) => (closeCompletion(v), sendCommand('run-all'), true) },
            ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, indentWithTab,
          ]),
          lang.current.of(language(engine, schema)),
          wrapping.current.of(wrap ? EditorView.lineWrapping : []),
          EditorView.updateListener.of((u) => { if (u.docChanged) changed.current(u.state.doc.toString()) }),
        ],
      }),
    })
    view.current = editor
    editor.focus()
    return () => editor.destroy()
  }, [])

  useEffect(() => {
    view.current?.dispatch({ effects: lang.current.reconfigure(language(engine, schema)) })
  }, [engine, schema])
  useEffect(() => { view.current?.dispatch({ effects: wrapping.current.reconfigure(wrap ? EditorView.lineWrapping : []) }) }, [wrap])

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
  }), [])

  return <div className="editor" ref={host} style={{ fontSize }} />
}
