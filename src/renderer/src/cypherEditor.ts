import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { LanguageSupport, StreamLanguage } from '@codemirror/language'

const WORDS = `match optional where return with unwind create merge set delete detach remove foreach call yield in transactions of rows on order by asc desc skip limit offset distinct as and or xor not is null
starts ends contains case when then else end exists count collect union all use load csv from headers explain profile show indexes constraints databases functions procedures transactions terminate
index constraint for require unique key node relationship if drop range text point fulltext vector lookup each options any shortest finish let filter insert true false`.split(/\s+/)
const KNOWN = new Set(WORDS)
const FUNCTIONS = `count collect sum avg min max stDev percentileCont elementId labels type keys properties nodes relationships length size startNode endNode shortestPath allShortestPaths coalesce head last tail range reverse reduce
any all none single exists toString toInteger toFloat toBoolean toStringOrNull toLower toUpper trim replace split substring left right date datetime localdatetime time localtime duration duration.between point point.distance timestamp
abs ceil floor round sign rand sqrt exp log randomUUID isEmpty valueType`.split(/\s+/)

const parser = StreamLanguage.define<{ long: boolean }>({
  name: 'cypher', startState: () => ({ long: false }),
  token(stream, state) {
    if (state.long) { if (stream.match(/^.*?\*\//)) state.long = false; else stream.skipToEnd(); return 'blockComment' }
    if (stream.eatSpace()) return null
    if (stream.match(/^\/\/.*/)) return 'lineComment'
    if (stream.match('/*')) { state.long = true; return 'blockComment' }
    if (stream.match(/^'(?:[^'\\]|\\.)*'?/) || stream.match(/^"(?:[^"\\]|\\.)*"?/)) return 'string'
    // A label or a type comes after a colon, and a value of a map does as well.
    if (stream.match(/^:\s*(?=[A-Z`])/)) { if (stream.match(/^(?:`(?:[^`]|``)*`?|[\p{L}_][\p{L}\p{N}_]*)(?!\s*\()/u)) return 'typeName'; return null }
    if (stream.match(/^`(?:[^`]|``)*`?/)) return 'variableName'
    if (stream.match(/^\.[\p{L}_][\p{L}\p{N}_]*/u)) return 'propertyName'
    if (stream.match(/^\$[\p{L}\p{N}_]+/u)) return 'number'
    if (stream.match(/^\d+(?:\.\d+)?(?:e[+-]?\d+)?/i)) return 'number'
    if (stream.match(/^[\p{L}_][\p{L}\p{N}_]*/u)) {
      const word = stream.current().toLowerCase()
      if (/^\s*:/.test(stream.string.slice(stream.pos))) return null
      return word === 'true' || word === 'false' || word === 'null' ? 'bool' : KNOWN.has(word) ? 'keyword' : null
    }
    stream.next()
    return null
  },
})
export const cypherParser = parser.parser

const quoted = (name: string): string => (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) ? name : `\`${name.replaceAll('`', '``')}\``)
const NAME = '(?:`((?:[^`]|``)+)`|([\\p{L}_][\\p{L}\\p{N}_]*))'

/** Offers labels and types after a colon, properties after a dot or in a map, and words elsewhere. */
export function cypherLanguage(schema: Record<string, string[]>): LanguageSupport {
  const types = Object.keys(schema).flatMap((k) => (k.startsWith('relationships.') ? [k.slice(14)] : []))
  const isType = new Set(types)
  const labels = Object.keys(schema).filter((k) => !k.startsWith('relationships.') && !isType.has(k))
  // A label can have the same name as a type.
  const every = [...new Set(Object.values(schema).flat())].filter((n) => !n.startsWith('<'))
  const complete = (context: CompletionContext): CompletionResult | null => {
    const start = Math.max(0, context.pos - 5000)
    const before = context.state.sliceDoc(start, context.pos)
    if (/\/\/[^\n]*$/.test(before)) return null
    const word = /[\p{L}\p{N}_]*$/u.exec(before)![0]
    const from = context.pos - word.length
    const lead = before.slice(0, before.length - word.length)
    const options = (names: string[], type: string): Completion[] => names.map((label) => ({ label, type, apply: quoted(label) }))
    const plain = lead.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, (s) => ' '.repeat(s.length))
    if (/['"]/.test(plain.slice(plain.lastIndexOf('\n') + 1))) return null
    /** The properties of what this name stands for in the query. */
    const of = (name: string): string[] => {
      const all = `${before}${context.state.sliceDoc(context.pos, context.pos + 2000)}`
      const found = [...all.matchAll(new RegExp(`([(\\[])\\s*${name}\\s*:\\s*${NAME}`, 'gu'))].map((m) => ({ link: m[1] === '[', label: (m[2] ?? m[3])!.replaceAll('``', '`') }))
      const own = found.flatMap(({ link, label }) => schema[link ? `relationships.${label}` : label] ?? []).filter((n) => !n.startsWith('<'))
      return own.length ? [...new Set(own)] : every
    }
    const open = (() => { let depth = 0; for (let i = plain.length - 1; i >= 0; i--) { const c = plain[i]!; if (/[)\]}]/.test(c)) depth++; else if (/[([{]/.test(c) && depth-- === 0) return { c, at: i } } return null })()
    const property = /([\p{L}_][\p{L}\p{N}_]*)\.$/u.exec(plain)
    if (property && !/\d$/.test(property[1]!)) return { from, options: options(of(property[1]!), 'column'), validFor: /^[\p{L}\p{N}_]*$/u }
    if (/[:|&]\s*$/.test(plain) && open?.c !== '{') return { from, options: options(open?.c === '[' ? types : labels, open?.c === '[' ? 'join' : 'table'), validFor: /^[\p{L}\p{N}_]*$/u }
    if (open?.c === '{' && /[{,]\s*$/.test(plain)) {
      const head = new RegExp(`([(\\[])[^()\\[\\]]*?:\\s*${NAME}\\s*$`, 'u').exec(plain.slice(0, open.at))
      const label = head && (head[2] ?? head[3])!.replaceAll('``', '`')
      if (label) return { from, options: options((schema[head[1] === '[' ? `relationships.${label}` : label] ?? every).filter((n) => !n.startsWith('<')), 'column').map((o) => ({ ...o, apply: `${o.apply as string}: ` })), validFor: /^[\p{L}\p{N}_]*$/u }
    }
    if (!word && !context.explicit) return null
    const names = [...new Set([...plain.matchAll(/[([]\s*([\p{L}_][\p{L}\p{N}_]*)\s*(?=[:)\]{])|\bAS\s+([\p{L}_][\p{L}\p{N}_]*)/giu)].map((m) => (m[1] ?? m[2])!))]
    return { from, options: [
      ...names.map((label): Completion => ({ label, type: 'column', boost: 10 })), ...WORDS.map((w): Completion => ({ label: w.toUpperCase(), type: 'keyword' })),
      ...FUNCTIONS.map((label): Completion => ({ label, type: 'routine', boost: -5, apply: `${label}(` })),
    ], validFor: /^[\p{L}\p{N}_]*$/u }
  }
  return new LanguageSupport(parser, parser.data.of({ autocomplete: complete, commentTokens: { line: '//', block: { open: '/*', close: '*/' } }, closeBrackets: { brackets: ['(', '[', '{', "'", '"', '`'] } }))
}
