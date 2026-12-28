import { javascriptLanguage } from '@codemirror/lang-javascript'
import { highlightCode, tagHighlighter, tags as t } from '@lezer/highlight'
import { useMemo, type ReactElement, type ReactNode } from 'react'
import type { Engine } from '../../shared/types'
import { DIALECTS } from './dialects'
import { cypherParser } from './cypherEditor'
import { elasticParser } from './elasticEditor'
import { redisLanguage } from './redisEditor'

const highlighter = tagHighlighter([
  { tag: [t.keyword, t.operatorKeyword], class: 'sql-keyword' }, { tag: [t.string, t.special(t.string)], class: 'sql-string' }, { tag: [t.number, t.bool, t.null], class: 'sql-number' },
  { tag: [t.lineComment, t.blockComment], class: 'sql-comment' }, { tag: [t.typeName, t.standard(t.name)], class: 'sql-type' },
])
const parserOf = (engine: Engine) => engine === 'neo4j' ? cypherParser : engine === 'elastic' || engine === 'couch' || engine === 'qdrant' ? elasticParser : (engine === 'mongodb' || engine === 'firestore' ? javascriptLanguage : engine === 'redis' ? redisLanguage({}).language : DIALECTS[engine].language).parser

/** Text in the colours of the editor, for places where it is only read. */
export function Sql({ text, engine, className = 'block' }: { text: string; engine: Engine | undefined; className?: string }): ReactElement {
  const parts = useMemo(() => {
    // Colours are not worth a wait.
    if (!engine || text.length > 100_000) return text
    const out: ReactNode[] = []
    highlightCode(text, parserOf(engine).parse(text), highlighter, (code, classes) => { out.push(classes ? <span key={out.length} className={classes}>{code}</span> : code) }, () => { out.push('\n') })
    return out
  }, [text, engine])
  return <code className={className}>{parts}</code>
}
