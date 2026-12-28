import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { LanguageSupport, StreamLanguage, type StringStream } from '@codemirror/language'

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH']
const ON_INDEX = ['_search', '_count', '_mapping', '_settings', '_doc/', '_update_by_query', '_delete_by_query', '_bulk', '_analyze', '_refresh', '_stats', '_alias', '_field_caps?fields=*']
const ON_CLUSTER = ['_cat/indices', '_cat/aliases', '_cat/shards', '_cat/nodes', '_cluster/health', '_cluster/settings', '_aliases', '_bulk', '_msearch', '_reindex', '_tasks', '_index_template', '_data_stream', '_search']
/** What a body can hold. The part after the name is put in with it. */
const KEYS: [string, string][] = [
  ['query', '{}'], ['size', '100'], ['from', '0'], ['sort', '[]'], ['aggs', '{}'], ['_source', '[]'], ['track_total_hits', 'true'], ['highlight', '{}'],
  ['bool', '{}'], ['filter', '[]'], ['must', '[]'], ['should', '[]'], ['must_not', '[]'], ['minimum_should_match', '1'],
  ['match', '{}'], ['match_phrase', '{}'], ['match_phrase_prefix', '{}'], ['match_all', '{}'], ['multi_match', '{}'], ['query_string', '{}'], ['term', '{}'], ['terms', '{}'], ['range', '{}'], ['exists', '{}'], ['prefix', '{}'], ['wildcard', '{}'], ['fuzzy', '{}'], ['ids', '{}'], ['nested', '{}'], ['knn', '{}'],
  ['gte', '""'], ['gt', '""'], ['lte', '""'], ['lt', '""'], ['field', '""'], ['value', '""'], ['order', '"desc"'],
  ['date_histogram', '{}'], ['calendar_interval', '"day"'], ['fixed_interval', '"1h"'], ['histogram', '{}'], ['interval', '10'], ['sum', '{}'], ['avg', '{}'], ['min', '{}'], ['max', '{}'], ['cardinality', '{}'], ['percentiles', '{}'], ['value_count', '{}'], ['top_hits', '{}'], ['composite', '{}'],
  ['mappings', '{}'], ['properties', '{}'], ['type', '"keyword"'], ['settings', '{}'], ['script', '{}'], ['source', '""'], ['params', '{}'],
]
/** The same for CouchDB. */
const COUCH = {
  inside: ['_find', '_all_docs?include_docs=true&limit=100', '_index', '_explain', '_design/', '_design_docs?include_docs=true', '_bulk_docs', '_changes?limit=100', '_compact', '_security'],
  root: ['_all_dbs', '_active_tasks', '_up', '_session'],
  keys: [
    ['selector', '{}'], ['fields', '[]'], ['sort', '[]'], ['limit', '100'], ['skip', '0'], ['index', '{}'], ['name', '""'], ['type', '"json"'], ['docs', '[]'], ['use_index', '""'], ['execution_stats', 'true'],
    ['$and', '[]'], ['$or', '[]'], ['$not', '{}'], ['$eq', '""'], ['$ne', '""'], ['$gt', '0'], ['$gte', '0'], ['$lt', '0'], ['$lte', '0'], ['$in', '[]'], ['$nin', '[]'], ['$exists', 'true'], ['$regex', '""'], ['$elemMatch', '{}'], ['$size', '1'], ['$type', '""'],
    ['views', '{}'], ['map', '""'], ['reduce', '"_count"'],
  ] as [string, string][],
}
/** And for Qdrant, whose collections come after /collections/. */
const QDRANT = {
  inside: ['points/scroll', 'points/query', 'points/count', 'points/payload?wait=true', 'points/delete?wait=true', 'points?wait=true', 'points/query/groups', 'facet', 'index?wait=true', 'aliases', 'snapshots'],
  root: ['collections/', 'aliases', 'cluster', 'telemetry', 'metrics'],
  keys: [
    ['filter', '{}'], ['limit', '100'], ['with_payload', 'true'], ['with_vector', 'false'], ['must', '[]'], ['should', '[]'], ['must_not', '[]'], ['min_should', '{}'],
    ['key', '""'], ['match', '{}'], ['value', '""'], ['any', '[]'], ['except', '[]'], ['text', '""'], ['range', '{}'], ['gte', '0'], ['gt', '0'], ['lte', '0'], ['lt', '0'], ['is_empty', '{}'], ['is_null', '{}'], ['has_id', '[]'], ['nested', '{}'], ['values_count', '{}'], ['geo_radius', '{}'],
    ['order_by', '{}'], ['direction', '"desc"'], ['offset', '0'], ['query', '[]'], ['using', '""'], ['score_threshold', '0.5'], ['prefetch', '[]'], ['fusion', '"rrf"'], ['params', '{}'], ['group_by', '""'], ['group_size', '3'], ['exact', 'true'],
    ['points', '[]'], ['id', '1'], ['payload', '{}'], ['vector', '[]'], ['vectors', '{}'], ['sparse_vectors', '{}'], ['size', '768'], ['distance', '"Cosine"'], ['field_name', '""'], ['field_schema', '"keyword"'],
  ] as [string, string][],
}
const WORDS = 'select from where group order by having limit and or not in like as asc desc is null between count sum avg min max distinct show tables describe stats eval keep drop sort rename dissect grok enrich row ts metadata mv_expand lookup join on case cast match query'.split(' ')
const SQL_WORDS = new Set(WORDS)

interface State { mode: 'none' | 'request' | 'words'; path: boolean; long: boolean }

function words(stream: StringStream): string | null {
  if (stream.match(/^(?:--|\/\/).*/)) return 'lineComment'
  if (stream.match(/^'(?:[^']|'')*'?/)) return 'string'
  if (stream.match(/^"[^"]*"?/)) return 'variableName'
  if (stream.match(/^\d+(?:\.\d+)?/)) return 'number'
  if (stream.match(/^[A-Za-z_@][\w.@-]*/)) return SQL_WORDS.has(stream.current().toLowerCase()) ? 'keyword' : null
  stream.next()
  return null
}

const parser = StreamLanguage.define<State>({
  name: 'elastic', startState: () => ({ mode: 'none', path: false, long: false }),
  token(stream, state) {
    if (state.long) { if (stream.match(/^.*?"""/)) state.long = false; else stream.skipToEnd(); return 'string' }
    const first = stream.sol() || /^\s*$/.test(stream.string.slice(0, stream.start))
    if (stream.sol()) state.path = false
    if (stream.eatSpace()) return null
    if (first) {
      if (stream.match(/^(?:GET|POST|PUT|DELETE|HEAD|PATCH)(?=\s)/i)) { state.mode = 'request'; state.path = true; return 'keyword' }
      if (state.mode !== 'words' && stream.match(/^(?:SELECT|SHOW|DESCRIBE|FROM|ROW|TS)\b/i)) { state.mode = 'words'; return 'keyword' }
    }
    if (state.path) { state.path = false; stream.match(/^\S+/); return 'typeName' }
    if (state.mode === 'words') {
      if (stream.match(';')) { state.mode = 'none'; return null }
      if (first && stream.match(/^#.*/)) return 'lineComment'
      return words(stream)
    }
    if (stream.match(/^(?:#|\/\/).*/)) return 'lineComment'
    if (stream.match('"""')) { if (!stream.match(/^.*?"""/)) { stream.skipToEnd(); state.long = true } return 'string' }
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return /^\s*:/.test(stream.string.slice(stream.pos)) ? 'propertyName' : 'string'
    if (stream.match(/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/i)) return 'number'
    if (stream.match(/^(?:true|false|null)\b/)) return 'bool'
    stream.next()
    return null
  },
})

/** The colours of requests, SQL and ES|QL. */
export const elasticParser = parser.parser

/** Offers indices and what can be done with them on the first line, and fields and parts of a query below it. */
export function elasticLanguage(indices: Record<string, string[]>, engine: 'elastic' | 'couch' | 'qdrant' = 'elastic'): LanguageSupport {
  const qdrant = engine === 'qdrant'
  const [inside, root, keys] = engine === 'couch' ? [COUCH.inside, COUCH.root, COUCH.keys] : qdrant ? [QDRANT.inside, QDRANT.root, QDRANT.keys] : [ON_INDEX, ON_CLUSTER, KEYS]
  const names: Completion[] = Object.keys(indices).map((label) => ({ label, type: 'class' }))
  const all = [...new Set(Object.values(indices).flat())]
  const complete = (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos)
    const before = line.text.slice(0, context.pos - line.from)
    if (/^\s*(?:#|\/\/)/.test(before)) return null
    const request = /^\s*(?:GET|POST|PUT|DELETE|HEAD|PATCH)\s+(\S*)$/i.exec(before)
    if (request) {
      const path = request[1]!
      const parts = path.replace(/^\//, '').split('/')
      if (qdrant && parts[0] === 'collections' && parts.length > 1) {
        const rest = parts.slice(2).join('/')
        return parts.length === 2 ? { from: context.pos - parts[1]!.length, options: names, validFor: /^[^/\s]*$/ } : { from: context.pos - rest.length, options: inside.map((label) => ({ label, type: 'function' })), validFor: /^[\w/]*$/ }
      }
      const last = parts.at(-1)!.split(',').at(-1)!
      const from = context.pos - last.length
      if (parts.length === 1) return { from, options: [...(qdrant ? [] : names).map((o) => ({ ...o, apply: path.startsWith('/') ? o.label : `/${o.label}` })), ...root.map((label) => ({ label, type: 'function', boost: -10, apply: path.startsWith('/') ? label : `/${label}` }))], validFor: /^[^/,\s]*$/ }
      return !qdrant && parts.length === 2 && !parts[0]!.startsWith('_') ? { from, options: inside.map((label) => ({ label, type: 'function' })), validFor: /^[\w]*$/ } : null
    }
    const word = /[$\w.@-]*$/.exec(before)![0]
    const from = context.pos - word.length
    if (/^\s*\w*$/.test(before) && (word || context.explicit)) {
      const start = [...METHODS.map((label) => ({ label, type: 'keyword', apply: `${label} /` })), ...(engine === 'elastic' ? ['SELECT', 'FROM'] : []).map((label) => ({ label, type: 'keyword' }))]
      if (/^[A-Z]*$/i.test(word) && !inBody(context)) return { from, options: start, validFor: /^\w*$/ }
    }
    // The fields of the index that the request is about, or else of all of them.
    const text = context.state.sliceDoc(Math.max(0, context.pos - 5000), context.pos)
    const heads = [...text.matchAll(/^\s*(?:(?:GET|POST|PUT|DELETE)\s+\/?(?:collections\/)?([^/\s?]+)|(?:SELECT|FROM)\b)/gim)]
    const current = heads.at(-1)
    const target = current?.[1] ?? /\bfrom\s+"?([\w.-]+)/i.exec(text.slice(current?.index ?? 0) + context.state.sliceDoc(context.pos, context.pos + 1000))?.[1]
    const fields: Completion[] = (target && indices[target] ? indices[target] : all).map((label) => ({ label, type: 'property', boost: 5 }))
    if (current && current[1] === undefined) {
      if (!word && !context.explicit) return null
      if (/\b(?:from|join)\s+"?$/i.test(before.slice(0, before.length - word.length))) return { from, options: names }
      return { from, options: [...fields, ...WORDS.map((w) => ({ label: w.toUpperCase(), type: 'keyword' }))] }
    }
    const lead = before.slice(0, before.length - word.length)
    if (!lead.endsWith('"')) return null
    // Closing the quote is left to the editor, which has put one after the cursor already.
    if (/[{,]\s*"$|^\s*"$/.test(lead)) {
      const closed = context.state.sliceDoc(context.pos, context.pos + 1) === '"'
      return { from, options: [...fields, ...keys.map(([label, rest]): Completion => ({
        label, type: 'keyword',
        apply: (view, _c, at, to) => {
          const text = `${label}": ${rest}`
          view.dispatch({ changes: { from: at, to: closed ? to + 1 : to, insert: text }, selection: { anchor: at + text.length - (/^\d|^true/.test(rest) ? 0 : 1) } })
        },
      }))], validFor: /^[$\w.@-]*$/ }
    }
    return /"(?:field|path|key|field_name|group_by)"\s*:\s*"$|\[\s*(?:"[^"]*",\s*)*"$/.test(lead) ? { from, options: fields, validFor: /^[\w.@-]*$/ } : null
  }
  return new LanguageSupport(parser, parser.data.of({ autocomplete: complete, commentTokens: { line: '#' }, closeBrackets: { brackets: ['(', '[', '{', '"'] } }))
}

/** Whether the cursor is between the brackets of a request that is not finished. */
function inBody(context: CompletionContext): boolean {
  const text = context.state.sliceDoc(Math.max(0, context.pos - 5000), context.pos).replace(/"(?:[^"\\\n]|\\.)*"/g, '')
  const start = Math.max(0, text.search(/^\s*(?:GET|POST|PUT|DELETE)\s(?![\s\S]*^\s*(?:GET|POST|PUT|DELETE)\s)/im))
  let depth = 0
  for (const c of text.slice(start)) depth += c === '{' || c === '[' ? 1 : c === '}' || c === ']' ? -1 : 0
  return depth > 0
}
