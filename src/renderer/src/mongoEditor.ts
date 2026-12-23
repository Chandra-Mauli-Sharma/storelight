import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { javascript, javascriptLanguage } from '@codemirror/lang-javascript'
import { mongoCollection } from '../../shared/mongo'

const METHODS = [
  ['find', '({})'], ['findOne', '({})'], ['aggregate', '([])'], ['countDocuments', '({})'], ['distinct', '("")'], ['insertOne', '({})'], ['insertMany', '([])'], ['updateOne', '({}, { $set: {} })'], ['updateMany', '({}, { $set: {} })'],
  ['replaceOne', '({}, {})'], ['deleteOne', '({})'], ['deleteMany', '({})'], ['createIndex', '({})'], ['getIndexes', '()'], ['stats', '()'], ['drop', '()'],
] as const
const CHAIN = ['sort({})', 'limit(50)', 'skip(0)', 'project({})', 'explain()']
const OPERATORS = [
  '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists', '$type', '$regex', '$and', '$or', '$nor', '$not', '$elemMatch', '$size', '$all', '$expr', '$set', '$unset', '$inc', '$push', '$pull', '$addToSet', '$rename',
  '$match', '$group', '$project', '$sort', '$limit', '$skip', '$unwind', '$lookup', '$addFields', '$count', '$facet', '$bucket', '$sample', '$sortByCount', '$sum', '$avg', '$min', '$max', '$first', '$last', '$dateTrunc', '$dateToString', '$toString', '$cond',
]

/** Offers the collections after db, what they can do after their name, and fields and operators inside a filter. */
export function mongoLanguage(collections: Record<string, string[]>) {
  const names = Object.keys(collections)
  const fields = [...new Set(Object.values(collections).flat())]
  const complete = (context: CompletionContext): CompletionResult | null => {
    const before = context.state.sliceDoc(Math.max(0, context.pos - 300), context.pos)
    const word = /[\w$]*$/.exec(before)![0]
    const from = context.pos - word.length
    const lead = before.slice(0, before.length - word.length)
    if (/\bdb\.$/.test(lead)) {
      return { from, options: [
        ...names.map((name) => ({ label: name, type: 'class', ...(/^[\w.]+$/.test(name) ? {} : { apply: mongoCollection(name).slice(3) }) })),
        ...['getCollectionNames()', 'stats()', 'runCommand({})', 'createCollection("")'].map((label) => ({ label, type: 'function', boost: -10 })),
      ] }
    }
    if (/\bdb(?:\.[\w$]+|\.getCollection\([^()]*\)|\[[^\]]*\])+\.$/.test(lead)) return { from, options: METHODS.map(([label, rest]) => ({ label, type: 'function', apply: label + rest })) }
    if (/\)\s*\.$/.test(lead)) return { from, options: CHAIN.map((label) => ({ label, type: 'function' })) }
    if (!word && !context.explicit) return null
    if (word.startsWith('$')) return { from, options: OPERATORS.map((label) => ({ label, type: 'keyword' })) }
    if (/[{,]\s*["']?$/.test(lead)) return { from, options: [...fields.map((label) => ({ label, type: 'property' })), ...OPERATORS.map((label) => ({ label, type: 'keyword', boost: -10 }))] }
    if (/["']\$$/.test(lead)) return { from, options: fields.map((label) => ({ label, type: 'property' })) }
    return /(?:^|[;\n])\s*$/.test(lead) ? { from, options: ['db', 'use', 'show collections', 'show dbs'].map((label) => ({ label, type: 'keyword' })) } : null
  }
  return [javascript(), javascriptLanguage.data.of({ autocomplete: complete })]
}
