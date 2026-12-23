import { snippetCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { builtIn } from '../../shared/snippets'
import type { Engine, SavedQuery } from '../../shared/types'
import { api } from './request'

let saved: SavedQuery[] = []
/** Reads the saved queries again, after one was changed. Every open editor offers them from then on. */
export async function loadSnippets(): Promise<void> { saved = (await api.savedQueries()).filter((q) => q.short) }

/** Offers saved queries by their short names. They come in place of a built-in one with the same name. */
export const snippetSource = (engine: Engine) => (context: CompletionContext): CompletionResult | null => {
  const word = context.matchBefore(/[\p{L}_][\p{L}\p{N}_]*/u)
  if (!word || word.to - word.from < 2) return null
  // After a dot stands a column or a table, and inside quotes or a comment there is no code.
  const before = context.state.sliceDoc(Math.max(0, word.from - 1), word.from)
  if (/[."'`:@$[\]]/.test(before) || /^(?:[^']*'[^']*')*[^']*'[^']*$/.test(context.state.doc.lineAt(word.from).text.slice(0, word.from - context.state.doc.lineAt(word.from).from))) return null
  // In the middle of a statement, a column is far more likely to be meant than a new statement.
  const start = /(?:^|[;(]|\n[ \t]*\n)\s*$/.test(context.state.sliceDoc(Math.max(0, word.from - 200), word.from))
  const own = saved.map((q) => ({ short: q.short!, name: q.name, text: q.sql }))
  const all = [...own, ...(start ? builtIn(engine) : []).filter((b) => !own.some((o) => o.short.toLowerCase() === b.short))]
  return {
    from: word.from,
    options: all.map((s): Completion => snippetCompletion(s.text, { label: s.short, detail: s.name, type: 'snippet', boost: start ? 20 : 0, info: s.text.replace(/[$#]\{(?:\d+:)?([^}]*)\}/g, '$1').slice(0, 600) })),
    validFor: /^[\p{L}\p{N}_]*$/u,
  }
}
