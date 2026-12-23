import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { LanguageSupport, StreamLanguage } from '@codemirror/language'
import { REDIS_COMMANDS } from '../../shared/redis'

const FIRST = new Set(REDIS_COMMANDS.map((c) => c.split(' ')[0]!))

/** Colours one command on each line, and offers commands first and groups of keys after them. */
export function redisLanguage(groups: Record<string, string[]>): LanguageSupport {
  const patterns = Object.keys(groups)
  const language = StreamLanguage.define<{ first: boolean }>({
    name: 'redis', startState: () => ({ first: true }),
    token(stream, state) {
      if (stream.sol()) state.first = true
      if (stream.eatSpace()) return null
      if (state.first && stream.peek() === '#') { stream.skipToEnd(); return 'lineComment' }
      const first = state.first
      state.first = false
      if (stream.match(/^"(?:[^"\\]|\\.)*"?|^'(?:[^'\\]|\\.)*'?/)) return 'string'
      stream.match(/^\S+/)
      if (first) return FIRST.has(stream.current().toUpperCase()) ? 'keyword' : null
      return /^-?\d+(?:\.\d+)?$/.test(stream.current()) ? 'number' : null
    },
  })
  const complete = (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos)
    const before = line.text.slice(0, context.pos - line.from)
    if (before.startsWith('#')) return null
    if (!/\s/.test(before.trimStart())) {
      if (!before.trim() && !context.explicit) return null
      return { from: line.from + before.length - before.trimStart().length, options: REDIS_COMMANDS.map((label) => ({ label, type: 'keyword' })), validFor: /^[\w. ]*$/ }
    }
    const word = /\S*$/.exec(before)![0]
    if (!word && !context.explicit) return null
    return { from: context.pos - word.length, options: patterns.map((label) => ({ label: label.replace(/\*$/, ''), detail: label, type: 'class' })) }
  }
  return new LanguageSupport(language, language.data.of({ autocomplete: complete, commentTokens: { line: '#' } }))
}
