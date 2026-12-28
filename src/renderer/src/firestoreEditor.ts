import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { javascript, javascriptLanguage } from '@codemirror/lang-javascript'
import { isGroup } from '../../shared/firestore'

const option = (label: string, type = 'function'): { label: string; type: string } => ({ label, type })
const START = ['collection("")', 'collectionGroup("")', 'doc("")', 'batch([])', 'listCollections()'].map((o) => option(o))
const QUERY = ['where("", "==", )', 'orderBy("", "desc")', 'limit(50)', 'get()', 'select("")', 'offset(0)', 'count().get()', 'sum("").get()', 'average("").get()'].map((o) => option(o))
const COLLECTION = [...QUERY, ...['doc("")', 'add({})'].map((o) => option(o))]
const DOCUMENT = ['get()', 'create({})', 'set({}, { merge: true })', 'update({})', 'delete()', 'collection("")', 'listCollections()'].map((o) => option(o))
const VALUES = ['FieldValue.serverTimestamp()', 'FieldValue.increment(1)', 'FieldValue.arrayUnion()', 'FieldValue.arrayRemove()', 'FieldValue.delete()', 'Timestamp("")', 'GeoPoint(0, 0)', 'Filter.or()', 'Filter.where("", "==", )'].map((o) => option(o, 'keyword'))
const OPERATORS = ['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains', 'array-contains-any'].map((o) => option(o, 'keyword'))

/** Offers what can follow db, a collection or a document, the collections where their name stands, and the fields where one is meant. */
export function firestoreLanguage(collections: Record<string, string[]>) {
  const names = Object.keys(collections)
  const fields = [...new Set(Object.values(collections).flat())].map((o) => option(o, 'property'))
  const complete = (context: CompletionContext): CompletionResult | null => {
    const before = context.state.sliceDoc(Math.max(0, context.pos - 400), context.pos)
    const word = /[\w$]*$/.exec(before)![0]
    const from = context.pos - word.length
    const lead = before.slice(0, before.length - word.length)
    if (/\bcollection\(\s*["']$/.test(lead)) return { from, options: names.filter((n) => !isGroup(n)).map((n) => option(n, 'class')) }
    if (/\bcollectionGroup\(\s*["']$/.test(lead)) return { from, options: names.map((n) => option(isGroup(n) ? n.slice(2) : n, 'class')) }
    if (/\b(?:where|orderBy|sum|average|select)\(\s*["']$/.test(lead)) return { from, options: fields }
    if (/\bwhere\([^()]*,\s*["']$/.test(lead)) return { from, options: OPERATORS }
    if (/\bdb\s*\.$/.test(lead)) return { from, options: START }
    if (/\bdoc\([^()]*\)\s*\.$/.test(lead)) return { from, options: DOCUMENT }
    if (/\bcollection(?:Group)?\([^()]*\)\s*\.$/.test(lead)) return { from, options: COLLECTION }
    if (/\)\s*\.$/.test(lead)) return { from, options: QUERY }
    if (/[{,]\s*$/.test(lead)) return { from, options: [...fields, ...VALUES] }
    if (/[(:]\s*$/.test(lead) && word) return { from, options: VALUES }
    return /(?:^|[;\n])\s*$/.test(lead) ? { from, options: [option('db', 'keyword')] } : null
  }
  return [javascript(), javascriptLanguage.data.of({ autocomplete: complete })]
}
