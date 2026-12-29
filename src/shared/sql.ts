/**
 * A small SQL tokenizer and the tools built on it: splitting scripts, finding the
 * statement at the cursor, and judging what a statement does before it runs.
 *
 * It does not validate SQL. It only has to be right about where strings, comments
 * and statements begin and end.
 */
import { judgeKafka, kafkaAiObjection, kafkaLiteral, quoteTopic } from './kafka'
import { databricksLiteral, databricksOutside, databricksTyped, splitDatabricks } from './databricks'
import { db2Literal, db2Typed, splitDb2 } from './db2'
import { hanaLiteral, hanaTyped, splitHana } from './hana'
import { redshiftLiteral, redshiftTyped } from './redshift'
import { spannerName, spannerTyped } from './spanner'
import { bigqueryLiteral, bigqueryOutside, bigqueryTyped, datasetParts, judgeBigquery, splitBigquery } from './bigquery'
import { splitBlocks } from './blocks'
import { trinoLiteral, trinoOutside, trinoTyped } from './trino'
import { judgeSnowflake, snowflakeLiteral, snowflakeOutside, splitSnowflake } from './snowflake'
import { cypherAiObjection, cypherLiteral, cypherName, judgeCypher, splitCypher } from './cypher'
import { fireCollection, fireLiteral, judgeFirestore } from './firestore'
import { couchAiObjection, couchLiteral, judgeCouch, splitCouch } from './couch'
import { judgeQdrant, qdrantAiObjection, qdrantLiteral, splitQdrant } from './qdrant'
import { influxAiObjection, influxLiteral, influxName, judgeInflux, splitInflux } from './influx'
import { cqlAiObjection, cqlLiteral, judgeCql, splitCql } from './cassandra'
import { cosmosLiteral, cosmosName, judgeCosmos } from './cosmos'
import { dynamoLiteral, judgeDynamo, splitDynamo } from './dynamo'
import { elasticAiObjection, elasticLiteral, judgeElastic, redactElastic, splitElastic } from './elastic'
import { judgeMongo, mongoAiObjection, mongoLiteral, splitMongo } from './mongo'
import { judgeOracle, oracleLiteral, oracleOutside, splitOracle } from './oracle'
import { judgeRedis, redactRedis, redisAiObjection, redisWord, splitRedis } from './redis'
import { isRelational, isSql, type ColumnKind, type Engine } from './types'

type TokenKind = 'word' | 'string' | 'ident' | 'comment' | 'hint' | 'semicolon' | 'symbol'
export interface Token {
  kind: TokenKind
  text: string
  start: number
  end: number
  /** Parenthesis depth. */
  depth: number
}

const WORD_START = /[\p{L}_$@]/u
const WORD = /[\p{L}\p{N}_$@]/u
/** In Oracle an @ comes before the name of another database, and a name can have a #. */
const ORACLE_START = /\p{L}/u
const ORACLE_WORD = /[\p{L}\p{N}_$#]/u
/** In HANA a table that is only for now has a name that starts with a #. */
const HANA_START = /[\p{L}_#]/u
const ORACLE_QUOTE: Record<string, string> = { '[': ']', '{': '}', '(': ')', '<': '>' }

export function tokenize(sql: string, engine: Engine, from = 0): Token[] {
  const tokens: Token[] = []
  const mysql = engine === 'mysql'
  const postgres = engine === 'postgres'
  const sqlite = engine === 'sqlite'
  const mssql = engine === 'mssql'
  const click = engine === 'clickhouse'
  const duck = engine === 'duckdb'
  const cql = engine === 'cassandra'
  const oracle = engine === 'oracle'
  const big = engine === 'bigquery' || engine === 'spanner'
  const snow = engine === 'snowflake'
  const trino = engine === 'trino'
  const influx = engine === 'influx'
  const neo = engine === 'neo4j'
  const red = engine === 'redshift'
  const bricks = engine === 'databricks'
  const cosmos = engine === 'cosmos'
  const hana = engine === 'hana'
  const db2 = engine === 'db2'
  const starts = oracle ? ORACLE_START : hana || db2 ? HANA_START : WORD_START
  const inside = oracle || hana || db2 ? ORACLE_WORD : WORD
  let i = from
  let depth = 0
  const n = sql.length

  const quoted = (start: number, quote: string, backslash: boolean): number => {
    let p = start + 1
    while (p < n) {
      if (backslash && sql[p] === '\\') p += 2
      else if (sql[p] === quote) {
        if (sql[p + 1] === quote) p += 2
        else return p + 1
      } else p++
    }
    return n
  }
  const push = (kind: TokenKind, start: number, end: number): void => {
    tokens.push({ kind, text: sql.slice(start, end), start, end, depth })
    i = end
  }

  while (i < n) {
    const c = sql[i]!
    const next = sql[i + 1]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (
      (c === '/' && next === '/' && (cql || snow || neo)) ||
      (c === '#' && (mysql || big || (click && (next === ' ' || next === '!')))) ||
      (c === '-' && next === '-' && !neo && (!mysql || sql[i + 2] === undefined || /[\s\x00-\x1f]/.test(sql[i + 2]!)))
    ) {
      const eol = sql.indexOf('\n', i)
      push('comment', i, eol < 0 ? n : eol)
      continue
    }
    if (c === '/' && next === '*') {
      // MySQL runs the content of /*! ... */, so it is not an ordinary comment.
      const executable = mysql && (sql[i + 2] === '!' || (sql[i + 2] === 'M' && sql[i + 3] === '!'))
      let p = i + 2
      let level = 1
      while (p < n && level > 0) {
        if (sql[p] === '*' && sql[p + 1] === '/') {
          level--
          p += 2
        } else if ((postgres || mssql || duck) && sql[p] === '/' && sql[p + 1] === '*') {
          level++
          p += 2
        } else p++
      }
      push(executable ? 'hint' : 'comment', i, Math.min(p, n))
      continue
    }
    if (big && (c === "'" || c === '"')) {
      // A text can be in three quotes on each side, and then holds single ones and line breaks.
      const quote = sql.startsWith(c.repeat(3), i) ? c.repeat(3) : c
      let p = i + quote.length
      while (p < n && !sql.startsWith(quote, p)) p += sql[p] === '\\' ? 2 : 1
      push('string', i, Math.min(n, p + quote.length))
      continue
    }
    if (c === "'") {
      push('string', i, quoted(i, "'", mysql || click || snow || influx || neo || red || bricks || cosmos))
      continue
    }
    if (c === '"') {
      push(mysql || neo || bricks || cosmos ? 'string' : 'ident', i, quoted(i, '"', mysql || click || influx || neo || bricks || cosmos))
      continue
    }
    if (c === '`' && !postgres && !mssql && !cql && !oracle && !snow && !trino && !influx && !red && !hana && !db2) {
      push('ident', i, quoted(i, '`', click || big))
      continue
    }
    if (c === '[' && sqlite) {
      const close = sql.indexOf(']', i)
      push('ident', i, close < 0 ? n : close + 1)
      continue
    }
    if (c === '[' && mssql) {
      push('ident', i, quoted(i, ']', false))
      continue
    }
    if ((postgres || duck) && (c === 'e' || c === 'E') && next === "'") {
      push('string', i, quoted(i + 1, "'", true))
      continue
    }
    if ((postgres || click || duck || cql || snow || red || bricks) && c === '$') {
      const tag = snow ? (next === '$' ? '$$' : undefined) : /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(i, i + 80))?.[0]
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length)
        push('string', i, close < 0 ? n : close + tag.length)
        continue
      }
    }
    if (oracle && /[nq]/i.test(c)) {
      // q'[it's]' ends where its own bracket does.
      const own = /^n?q'([^\s])/i.exec(sql.slice(i, i + 4))
      if (own) {
        const close = sql.indexOf(`${ORACLE_QUOTE[own[1]!] ?? own[1]!}'`, i + own[0].length)
        push('string', i, close < 0 ? n : close + 2)
        continue
      }
    }
    if (influx && c === '/') {
      // A pattern stands where a value or a name would. Elsewhere it divides.
      const before = tokens.findLast((t) => t.kind !== 'comment')
      if (before && (/^[~,(=]$/.test(before.text) || (before.kind === 'word' && /^(?:from|select|by|in|distinct|and|or|where)$/i.test(before.text)))) {
        let p = i + 1
        while (p < n && sql[p] !== '/') p += sql[p] === '\\' ? 2 : 1
        push('string', i, Math.min(n, p + 1))
        continue
      }
    }
    if (c === ';') {
      push('semicolon', i, i + 1)
      continue
    }
    if (starts.test(c)) {
      let p = i + 1
      while (p < n && inside.test(sql[p]!)) p++
      push('word', i, p)
      continue
    }
    if (/\d/.test(c)) {
      let p = i + 1
      while (p < n && /[\p{L}\p{N}_.]/u.test(sql[p]!)) p++
      push('symbol', i, p)
      continue
    }
    if (c === '(') {
      push('symbol', i, i + 1)
      depth++
      continue
    }
    if (c === ')') {
      depth = Math.max(0, depth - 1)
      push('symbol', i, i + 1)
      continue
    }
    push('symbol', i, i + 1)
  }
  return tokens
}

export interface Statement {
  sql: string
  start: number
  end: number
}

/** Splits a script into statements. Understands the mysql client's DELIMITER command. */
export function splitStatements(script: string, engine: Engine): Statement[] {
  if (engine === 'mongodb' || engine === 'firestore') return splitMongo(script)
  if (engine === 'redis') return splitRedis(script)
  if (engine === 'elastic') return splitElastic(script)
  if (engine === 'cassandra') return splitCql(script)
  if (engine === 'dynamo') return splitDynamo(script)
  if (engine === 'neo4j') return splitCypher(script)
  if (engine === 'couch') return splitCouch(script)
  if (engine === 'qdrant') return splitQdrant(script)
  if (engine === 'influx') return splitInflux(script)
  if (engine === 'bigquery') return splitBigquery(script)
  if (engine === 'databricks') return splitDatabricks(script)
  if (engine === 'snowflake') return splitSnowflake(script)
  if (engine === 'hana') return splitHana(script)
  if (engine === 'db2') return splitDb2(script)
  if (engine === 'trino') return splitBlocks(script, engine, () => false)
  const out: Statement[] = []
  const add = (start: number, end: number): void => {
    const raw = script.slice(start, end)
    const sql = raw.trim()
    if (!sql) return
    if (tokenize(sql, engine).every((t) => t.kind === 'comment')) return
    const at = start + raw.indexOf(sql)
    out.push({ sql, start: at, end: at + sql.length })
  }

  if (engine === 'mysql' && /^[ \t]*delimiter[ \t]+\S/im.test(script)) {
    return splitWithDelimiter(script, engine, add, out)
  }

  if (engine === 'mssql') {
    splitBatches(script, add)
    return out
  }

  if (engine === 'oracle') {
    splitOracle(script, add)
    return out
  }

  let start = 0
  let atomic = 0
  let previous = ''
  let trigger = false
  for (const t of tokenize(script, engine)) {
    if (t.kind === 'word' && engine === 'postgres') {
      // CREATE FUNCTION ... BEGIN ATOMIC a; b; END is one statement.
      const word = t.text.toUpperCase()
      if (word === 'ATOMIC' && previous === 'BEGIN') atomic = 1
      else if (atomic > 0 && word === 'CASE') atomic++
      else if (atomic > 0 && word === 'END') atomic--
      previous = word
    }
    if (t.kind === 'word' && engine === 'sqlite') {
      // CREATE TRIGGER ... BEGIN a; b; END is one statement.
      const word = t.text.toUpperCase()
      if (word === 'TRIGGER' && ['CREATE', 'TEMP', 'TEMPORARY'].includes(previous)) trigger = true
      else if (trigger && atomic === 0 && word === 'BEGIN') atomic = 1
      else if (atomic > 0 && word === 'CASE') atomic++
      else if (atomic > 0 && word === 'END') atomic--
      previous = word
    }
    if (t.kind === 'semicolon' && atomic === 0) {
      trigger = false
      previous = ''
      add(start, t.start)
      start = t.end
    }
  }
  add(start, script.length)
  return out
}

const MODULE = /^(?:PROC|PROCEDURE|FUNCTION|TRIGGER)$/
/** What can be tested with IF EXISTS in a DROP or ALTER, unlike the IF that starts a condition. */
const DROPPABLE = /^(?:TABLE|VIEW|PROC|PROCEDURE|FUNCTION|TRIGGER|INDEX|SCHEMA|COLUMN|CONSTRAINT|DATABASE|USER|ROLE|TYPE|SEQUENCE|SYNONYM|STATISTICS|AGGREGATE|ASSEMBLY|DEFAULT|RULE)$/

/**
 * Splits T-SQL at GO and at semicolons. From a variable, a block or the body of a routine on, the
 * rest of a batch stays in one piece, because it only works when it is sent together.
 */
function splitBatches(script: string, add: (start: number, end: number) => void): void {
  let start = 0
  let together = false
  const tokens = tokenize(script, 'mssql')
  for (const [i, t] of tokens.entries()) {
    const word = t.kind === 'word' ? t.text.toUpperCase() : ''
    if (word === 'GO') {
      const from = script.lastIndexOf('\n', t.start) + 1
      const eol = script.indexOf('\n', t.end)
      const end = eol < 0 ? script.length : eol
      if (!script.slice(from, t.start).trim() && /^\s*(?:--.*)?$/.test(script.slice(t.end, end))) {
        add(start, t.start)
        start = end
        together = false
        continue
      }
    }
    if (together) continue
    const near = (n: number): string => (tokens[i + n]?.kind === 'word' ? tokens[i + n]!.text.toUpperCase() : '')
    if (word === 'DECLARE' || word === 'WHILE' || (word === 'BEGIN' && !/^(?:TRAN|TRANSACTION|DISTRIBUTED)$/.test(near(1))) || (word === 'IF' && !DROPPABLE.test(near(-1)))) together = true
    else if ((word === 'CREATE' || word === 'ALTER') && (MODULE.test(near(1)) || (near(1) === 'OR' && near(2) === 'ALTER' && MODULE.test(near(3))))) together = true
    else if (t.kind === 'semicolon') {
      add(start, t.start)
      start = t.end
    }
  }
  add(start, script.length)
}

function splitWithDelimiter(
  script: string,
  engine: Engine,
  add: (start: number, end: number) => void,
  out: Statement[],
): Statement[] {
  let delimiter = ';'
  let start = 0
  let pos = 0
  while (pos < script.length) {
    const lineStart = pos === 0 || script[pos - 1] === '\n'
    if (lineStart && /^[ \t]*delimiter[ \t]/i.test(script.slice(pos, pos + 200))) {
      const command = /^[ \t]*delimiter[ \t]+(\S+)[^\n]*(?:\n|$)/i.exec(script.slice(pos))
      // Comments may come before the command, but not the start of a statement.
      if (command && tokenize(script.slice(start, pos), engine).every((t) => t.kind === 'comment')) {
        delimiter = command[1]!
        pos += command[0].length
        start = pos
        continue
      }
    }
    if (script.startsWith(delimiter, pos)) {
      add(start, pos)
      pos += delimiter.length
      start = pos
      continue
    }
    const c = script[pos]!
    if (c === "'" || c === '"' || c === '`' || c === '#' || c === '-' || c === '/') {
      const token = firstToken(script, engine, pos)
      pos = token && token.start === pos ? token.end : pos + 1
    } else pos++
  }
  add(start, script.length)
  return out
}

function firstToken(script: string, engine: Engine, pos: number): Token | undefined {
  // Quoted text rarely spans far, so look at a short window first.
  for (const size of [400, script.length]) {
    const token = tokenize(script.slice(pos, pos + size), engine)[0]
    if (!token) return undefined
    if (token.end < size || pos + size >= script.length) {
      return { ...token, start: token.start + pos, end: token.end + pos }
    }
  }
  return undefined
}

/** The statement under the cursor, or the one just before it. */
export function statementAt(script: string, engine: Engine, offset: number): Statement | null {
  const all = splitStatements(script, engine)
  let best: Statement | null = null
  for (const s of all) {
    if (s.start <= offset) best = s
    else break
  }
  return best ?? all[0] ?? null
}

/** Something that ends a routine and is not used inside it, not even in a comment or a web address. */
export function freeDelimiter(sql: string): string {
  let end = '//'
  while (sql.includes(end)) end += '/'
  return end
}

/**
 * A script that holds just this statement. The body of a MySQL routine has semicolons of its own,
 * so without another delimiter it would be cut in pieces. `lead` is the length of what was added before it.
 */
export function asScript(sql: string, engine: Engine): { text: string; lead: number } {
  if (engine !== 'mysql' || splitStatements(sql, engine).length < 2) return { text: sql, lead: 0 }
  const lead = `DELIMITER ${freeDelimiter(sql)}\n`
  return { text: lead + sql, lead: lead.length }
}

export type StatementEffect = 'read' | 'write' | 'schema' | 'transaction' | 'session' | 'unknown'
export interface Judgement {
  verb: string
  effect: StatementEffect
  /** Plain-language reasons to stop and ask before running. */
  dangers: string[]
}

const READ = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'VALUES', 'TABLE', 'HELP', 'FETCH'])
const WRITE = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'CALL', 'DO', 'LOAD', 'COPY', 'IMPORT', 'EXECUTE'])
const SCHEMA = new Set([
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'COMMENT', 'REINDEX',
  'OPTIMIZE', 'REPAIR', 'ANALYZE', 'VACUUM', 'CLUSTER', 'REFRESH',
])
const TRANSACTION = new Set(['BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'END', 'ABORT', 'SAVEPOINT', 'RELEASE'])
const SESSION = new Set(['SET', 'USE', 'RESET', 'DISCARD', 'DEALLOCATE', 'PREPARE', 'DECLARE', 'CLOSE'])

const effectOf = (verb: string): StatementEffect =>
  READ.has(verb) ? 'read' : WRITE.has(verb) ? 'write' : SCHEMA.has(verb) ? 'schema' : TRANSACTION.has(verb) ? 'transaction' : SESSION.has(verb) ? 'session' : 'unknown'

/** Words that start a statement in T-SQL. All are reserved, so none can be a plain name. */
const T_SQL = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'EXEC', 'EXECUTE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'DENY', 'KILL', 'SHUTDOWN', 'BACKUP', 'RESTORE', 'DBCC', 'BULK', 'RECONFIGURE',
  'CHECKPOINT', 'COMMIT', 'ROLLBACK', 'SAVE', 'WRITETEXT', 'UPDATETEXT', 'SETUSER', 'REVERT', 'WAITFOR', 'USE', 'DECLARE', 'SET', 'BEGIN', 'IF', 'WHILE', 'RETURN', 'GOTO', 'DEALLOCATE', 'OPEN', 'CLOSE',
])
const RANK: StatementEffect[] = ['read', 'transaction', 'session', 'write', 'schema', 'unknown']

/** T-SQL needs nothing between two statements, so every word that can start one is looked at. */
function judgeTsql(sql: string): Judgement {
  const tokens = tokenize(sql, 'mssql').filter((t) => t.kind !== 'comment')
  const words = tokens.map((t) => (t.kind === 'word' ? t.text.toUpperCase() : ''))
  const first = words[0] ?? ''
  const dangers = new Set<string>()
  if (first === 'EXPLAIN') return judgeTsql(sql.slice(tokens[words[1] === 'ANALYZE' ? 2 : 1]?.start ?? sql.length))
  // Nothing in the body of a routine runs yet.
  const body = (first === 'CREATE' || first === 'ALTER') && words.slice(1, 5).some((w) => MODULE.test(w) || w === 'VIEW')
  let verb = first
  let effect: StatementEffect = first === 'WITH' || first === 'PRINT' || first === 'SELECT' ? 'read' : first === 'SAVE' ? 'transaction' : first === 'DENY' ? 'schema' : effectOf(first)
  const raise = (to: StatementEffect): void => { if (RANK.indexOf(to) > RANK.indexOf(effect)) effect = to }
  if (body) return { verb, effect: 'schema', dangers: [] }
  let merging = false
  for (const [i, word] of words.entries()) {
    // Reaches other servers and files, where anything can happen.
    if (/^(?:OPENQUERY|OPENROWSET|OPENDATASOURCE)$/.test(word)) raise('unknown')
    if (word === 'INTO' && !['INSERT', 'MERGE'].includes(words[i - 1]!)) raise('write')
    if (!T_SQL.has(word)) continue
    // Hints, not statements.
    if ((word === 'MERGE' && (words[i + 1] === 'JOIN' || words[i + 1] === 'UNION')) || (word === 'USE' && ['HINT', 'PLAN'].includes(words[i + 1]!))) continue
    if (word === 'IF' && DROPPABLE.test(words[i - 1] ?? '')) continue
    if (first === 'WITH' && effect === 'read' && effectOf(word) === 'write') verb = word
    const inside = word === 'SET' && ['UPDATE', 'MERGE', 'ALTER'].includes(verb)
    if (!inside) raise(['DECLARE', 'SET', 'BEGIN', 'IF', 'WHILE', 'RETURN', 'USE', 'GOTO', 'CLOSE', 'DEALLOCATE', 'REVERT', 'SETUSER'].includes(word) ? 'session' : word === 'DENY' ? 'schema' : effectOf(word))
    if (word === 'MERGE') merging = true
    if ((word === 'UPDATE' || word === 'DELETE') && !merging) {
      const next = words.findIndex((w, n) => n > i && (w === 'UPDATE' || w === 'DELETE' || w === 'TRUNCATE' || w === 'DROP'))
      const own = words.slice(i, next < 0 ? undefined : next)
      if (first !== 'ALTER' && first !== 'CREATE' && first !== 'GRANT' && first !== 'DENY' && first !== 'REVOKE' && !own.includes('WHERE')) {
        dangers.add(word === 'UPDATE' ? 'It updates every row, because it has no WHERE clause.' : 'It deletes every row, because it has no WHERE clause.')
      }
    }
    if (word === 'DROP') dangers.add(first === 'ALTER' ? 'It drops part of an object.' : 'It permanently drops an object.')
    if (word === 'TRUNCATE') dangers.add('It permanently empties a table.')
  }
  if (first === 'WITH' && verb === 'WITH') verb = 'SELECT'
  return { verb, effect, dangers: [...dangers] }
}

export function judge(sql: string, engine: Engine): Judgement {
  if (engine === 'mssql') return judgeTsql(sql)
  if (engine === 'mongodb') return judgeMongo(sql)
  if (engine === 'redis') return judgeRedis(sql)
  if (engine === 'elastic') return judgeElastic(sql)
  // Hints for a whole statement of Spanner stand before it.
  if (engine === 'spanner' && /^\s*@\{/.test(sql)) return judge(sql.replace(/^\s*@\{[^}]*\}/, ''), engine)
  if (engine === 'cassandra') return judgeCql(sql)
  if (engine === 'dynamo') return judgeDynamo(sql)
  if (engine === 'cosmos') return judgeCosmos(sql)
  if (engine === 'neo4j') return judgeCypher(sql)
  if (engine === 'couch') return judgeCouch(sql)
  if (engine === 'kafka') return judgeKafka(sql)
  if (engine === 'qdrant') return judgeQdrant(sql)
  if (engine === 'firestore') return judgeFirestore(sql)
  if (engine === 'influx') return judgeInflux(sql)
  const special = engine === 'oracle' ? judgeOracle(sql) : engine === 'bigquery' ? judgeBigquery(sql) : engine === 'snowflake' ? judgeSnowflake(sql) : null
  if (special) return special
  const tokens = tokenize(sql, engine).filter((t) => t.kind !== 'comment')
  const words = tokens.filter((t) => t.kind === 'word').map((t) => ({ text: t.text.toUpperCase(), depth: t.depth }))
  const dangers: string[] = []
  if (tokens.some((t) => t.kind === 'hint')) return { verb: words[0]?.text ?? '', effect: 'unknown', dangers }

  let verb = words[0]?.text ?? ''
  const top = words.filter((w) => w.depth === (words[0]?.depth ?? 0))

  if (engine === 'sqlite') {
    if (verb === 'EXPLAIN') return { verb, effect: 'read', dangers }
    if (verb === 'PRAGMA') {
      const name = tokens.filter((t) => t.kind !== 'symbol').at(tokens[2]?.text === '.' ? 2 : 1)?.text.toLowerCase() ?? ''
      const asks = /^(?:table_x?info|table_list|index_x?info|index_list|foreign_key_list|foreign_key_check|integrity_check|quick_check)$/.test(name)
      const acts = /^(?:wal_checkpoint|optimize|incremental_vacuum|shrink_memory)$/.test(name)
      return { verb, effect: asks || (tokens.length <= (tokens[2]?.text === '.' ? 4 : 2) && !acts) ? 'read' : acts ? 'write' : 'session', dangers }
    }
    // Both reach other files.
    if (verb === 'ATTACH' || verb === 'DETACH') return { verb, effect: 'unknown', dangers }
  }

  if (engine === 'duckdb') {
    // A query can start with the table, and PIVOT and SUMMARIZE are queries of their own.
    if (verb === 'FROM' || verb === 'SUMMARIZE' || verb === 'PIVOT' || verb === 'UNPIVOT') return { verb, effect: 'read', dangers }
    if (verb === 'PRAGMA') return { verb, effect: /^(?:table_info|show_tables|show_tables_expanded|show_databases|show|database_size|version|platform|functions|collations|storage_info|user_agent)$/i.test(tokens[1]?.text ?? '') && !tokens.some((t) => t.text === '=') ? 'read' : 'session', dangers }
    if (verb === 'EXPORT' || verb === 'CHECKPOINT') return { verb, effect: 'write', dangers }
    // These reach other files, or bring in code.
    if (verb === 'ATTACH' || verb === 'DETACH' || verb === 'INSTALL' || verb === 'LOAD' || verb === 'IMPORT' || verb === 'FORCE') return { verb, effect: 'unknown', dangers }
    if (verb === 'WITH' && top.find((w) => ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'FROM', 'VALUES', 'TABLE', 'PIVOT', 'UNPIVOT'].includes(w.text))?.text === 'FROM') return { verb: 'SELECT', effect: 'read', dangers }
  }

  if (verb === 'EXPLAIN' || verb === 'DESCRIBE' || verb === 'DESC') {
    // EXPLAIN ANALYZE really runs the statement.
    if (!words.slice(0, 12).some((w) => w.text === 'ANALYZE')) return { verb, effect: 'read', dangers }
    const inner = tokens.find(
      (t, i) => i > 0 && t.kind === 'word' && t.depth === 0 &&
        ['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'TABLE', 'VALUES', 'CREATE', 'EXECUTE'].includes(t.text.toUpperCase()),
    )
    return inner ? judge(sql.slice(inner.start), engine) : { verb, effect: 'unknown', dangers }
  }

  if (verb === 'ANALYZE' && words[1] && (READ.has(words[1].text) || WRITE.has(words[1].text))) {
    // MariaDB spells EXPLAIN ANALYZE as ANALYZE <statement>.
    return judge(sql.slice(tokens.filter((t) => t.kind === 'word')[1]!.start), engine)
  }

  if (engine === 'db2') {
    if (verb === 'CALL' || verb === 'BEGIN' && words.length > 1) return { verb, effect: 'unknown', dangers }
    // A query can read the rows that a change inside it leaves behind.
    if ((READ.has(verb) || verb === 'WITH') && tokens.some((t, i) => t.kind === 'word' && /^(?:INSERT|UPDATE|DELETE|MERGE)$/i.test(t.text) && tokens[i - 1]?.text === '(')) return { verb, effect: 'write', dangers }
  }
  if (engine === 'hana' && (verb === 'UPSERT' || verb === 'CALL')) return { verb, effect: verb === 'CALL' ? 'unknown' : 'write', dangers }

  // What a procedure does, or a statement that was prepared earlier, cannot be told from here.
  if (engine === 'trino' && (verb === 'CALL' || verb === 'EXECUTE')) return { verb, effect: 'unknown', dangers }

  if (engine === 'clickhouse') {
    // A query can start with the table. EXISTS and CHECK TABLE only look.
    if (verb === 'FROM' || verb === 'EXISTS' || verb === 'CHECK') return { verb, effect: 'read', dangers }
    if (verb === 'EXCHANGE' || verb === 'UNDROP') return { verb, effect: 'schema', dangers }
    if (verb === 'DETACH') dangers.push('The server forgets this until it is attached again.')
    if (verb === 'ALTER' && top.some((w, i) => w.text === 'DELETE' && top[i - 1]?.text !== 'TTL')) dangers.push('It deletes rows, which cannot be undone.')
  }

  if (verb === 'WITH') {
    const main = top.slice(1).find((w) => ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TABLE', 'VALUES'].includes(w.text))
    verb = main?.text ?? 'WITH'
    if (verb === 'WITH') return { verb, effect: 'unknown', dangers }
    const nested = tokens.some(
      (t, i) => t.kind === 'word' && t.depth > 0 && tokens[i - 1]?.text === '(' &&
        ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(t.text.toUpperCase()),
    )
    if (nested && READ.has(verb)) return { verb, effect: 'write', dangers }
  }

  if ((verb === 'UPDATE' || verb === 'DELETE') && !top.some((w) => w.text === 'WHERE')) {
    dangers.push(verb === 'UPDATE' ? 'It updates every row, because it has no WHERE clause.' : 'It deletes every row, because it has no WHERE clause.')
  }
  if (verb === 'DROP') dangers.push('It permanently drops an object.')
  if (verb === 'TRUNCATE') dangers.push('It permanently empties a table.')
  if (verb === 'ALTER' && top.some((w) => w.text === 'DROP')) dangers.push('It drops part of an object.')

  let effect: StatementEffect = 'unknown'
  if (READ.has(verb)) {
    const toFile = engine === 'mysql' && words.some((w) => w.text === 'OUTFILE' || w.text === 'DUMPFILE')
    const intoTarget = toFile || (verb === 'SELECT' && top.some((w) => w.text === 'INTO'))
    effect = intoTarget ? 'write' : 'read'
  } else if (WRITE.has(verb)) effect = 'write'
  else if (SCHEMA.has(verb)) effect = 'schema'
  else if (TRANSACTION.has(verb)) effect = 'transaction'
  else if (SESSION.has(verb)) effect = 'session'
  return { verb, effect, dangers }
}

/** Why a statement may not run on a read-only connection, or null when it may. */
export function readOnlyObjection(sql: string, engine: Engine): string | null {
  const { effect, verb } = judge(sql, engine)
  if (effect === 'read') return null
  if (!isSql(engine) && (effect === 'session' || effect === 'transaction')) return null
  if (effect === 'transaction' || effect === 'session') {
    // These could switch the server's own read-only guard off.
    const loosens = /read\s+write|read_?only|session_authorization|\brole\b|\b(?:global|persist)\b|^\s*(?:discard|reset)\s+all/i.test(sql)
    if (!loosens && verb !== 'PREPARE') return null
  }
  return `This connection is read-only, so ${verb || 'this statement'} was not sent to the server.`
}

/** Functions that a SELECT can call to reach files, other servers or other sessions. */
const REACHES_OUT =
  /^(?:pg_(?:terminate|cancel)_backend|pg_(?:read|stat|write)_\w*file\w*|pg_ls_\w+|pg_file_\w+|pg_reload_conf|pg_rotate_logfile|pg_promote|pg_switch_wal|pg_logical_\w+|pg_(?:create|drop)_\w+|lo_\w+|dblink\w*|query_to_xml\w*|database_to_xml\w*|set_config|load_file|sys_exec|sys_eval|get_lock|release_\w*lock\w*|pg_(?:try_)?advisory_\w+|pg_sleep\w*|sleep|benchmark|fn_(?:get_audit_file|trace_gettable|xe_file\w*|dump_dblog)|dm_os_(?:file|enumerate)\w*)$/i

/** What makes ClickHouse read files, other servers or programs, or wait. */
const CLICKHOUSE_OUT = /^(?:file\w*|url\w*|s3\w*|gcs\w*|hdfs\w*|remote|remoteSecure|mysql|postgresql|mongodb|redis|sqlite|jdbc|odbc|executable\w*|azureBlobStorage\w*|iceberg\w*|deltaLake\w*|hudi\w*|paimon\w*|ytsaurus|arrowFlight|input|catboostEvaluate|ai\w+|sleep\w*)$/i

/** What makes DuckDB read files or other servers, run text as a query, or show secrets. */
const DUCKDB_OUT = /^(?:read_\w+|\w+_scan(?:_\w+)?|glob|sniff_\w+|parquet_\w+|query|query_table|current_setting|write_log|sleep_ms|json_execute_serialized_sql|which_secret|duckdb_(?:secrets|settings|logs\w*|external_\w+)|\w*external_resource\w*|\w+_(?:attach|query|execute)|load_\w+|st_read\w*)$/i
/** DuckDB reads a file where its name stands in place of a table. */
function duckdbFile(sql: string): string | null {
  const tokens = tokenize(sql, 'duckdb').filter((t) => t.kind !== 'comment')
  for (const [i, t] of tokens.entries()) {
    if (t.kind !== 'string' && !(t.kind === 'ident' && /[./\\:*?]/.test(t.text))) continue
    const before = tokens.slice(0, i).reverse()
    if (before[0]?.text === '.') continue
    // In a list of tables, what matters is the word that started the list.
    const clause = before[0]?.text === ',' ? before.find((b) => b.kind === 'word' && b.depth === t.depth && /^(?:SELECT|FROM|JOIN|WHERE|GROUP|ORDER|VALUES|SET|ON|HAVING|BY|USING)$/i.test(b.text)) : before[0]
    if (clause?.kind === 'word' && /^(?:FROM|JOIN|SUMMARIZE|DESCRIBE|DESC|TABLE|PIVOT|UNPIVOT|INTO|TO)$/i.test(clause.text)) return t.text
  }
  return null
}

/** Why an AI tool may not run a statement as a plain read, or null when it may. */
export function aiReadObjection(sql: string, engine: Engine): string | null {
  if (splitStatements(sql, engine).length !== 1) return 'Send exactly one statement at a time.'
  const { effect, verb } = judge(sql, engine)
  if (effect !== 'read' || verb === 'FETCH') return `${verb || 'This statement'} is not a read.`
  if (engine === 'mongodb') return mongoAiObjection(sql)
  if (engine === 'redis') return redisAiObjection(sql)
  if (engine === 'elastic') return elasticAiObjection(sql)
  if (engine === 'cassandra') return cqlAiObjection(sql)
  if (engine === 'dynamo' || engine === 'cosmos' || engine === 'firestore') return null
  if (engine === 'neo4j') return cypherAiObjection(sql)
  if (engine === 'couch') return couchAiObjection(sql)
  if (engine === 'kafka') return kafkaAiObjection(sql)
  if (engine === 'qdrant') return qdrantAiObjection(sql)
  if (engine === 'influx') return influxAiObjection(sql)
  return outsideObjection(sql, engine)
}

/** Why a statement may do more than what it says, by calling a function that reaches out of the query. */
export function outsideObjection(sql: string, engine: Engine): string | null {
  const tokens = tokenize(sql, engine).filter((t) => t.kind !== 'comment')
  const calls = tokens.filter((t, i) => (t.kind === 'word' || t.kind === 'ident') && tokens[i + 1]?.text === '(')
  const outside = calls.map((t) => t.text.replace(/^["`[]|["`\]]$/g, '')).find((n) => REACHES_OUT.test(n) || (engine === 'clickhouse' && CLICKHOUSE_OUT.test(n)) || (engine === 'duckdb' && DUCKDB_OUT.test(n)))
  if (outside) return `${outside} can affect more than this query.`
  if (engine === 'oracle') return oracleOutside(sql)
  if (engine === 'bigquery') return bigqueryOutside(sql)
  if (engine === 'snowflake') return snowflakeOutside(sql)
  if (engine === 'databricks') return databricksOutside(sql)
  if (engine === 'trino' && trinoOutside(sql)) return trinoOutside(sql)
  if (engine === 'duckdb') {
    const file = duckdbFile(sql)
    if (file) return `${file} would be read as a file, which can hold more than this database does.`
  }
  // U&"..." can spell any name in escapes, which would hide it from the check above.
  if ((engine === 'postgres' || engine === 'trino') && /\bu&"/i.test(sql)) return 'Names written as U&"..." are not accepted.'
  return null
}

export function quoteIdent(name: string, engine: Engine): string {
  if (engine === 'clickhouse' || engine === 'bigquery') return `\`${name.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``
  if (engine === 'spanner') return spannerName(name)
  if (engine === 'influx') return influxName(name)
  if (engine === 'neo4j') return cypherName(name)
  if (engine === 'cosmos') return cosmosName(name)
  if (engine === 'kafka') return quoteTopic(name)
  const q = engine === 'mysql' || engine === 'databricks' ? '`' : '"'
  if (engine === 'mssql') return `[${name.replaceAll(']', ']]')}]`
  if (name.includes('\0')) throw new Error('A name cannot contain a NUL character.')
  return q + name.replaceAll(q, q + q) + q
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

export function qualified(schema: string, name: string, engine: Engine): string {
  // A query of Spanner cannot reach another database, DynamoDB has nothing around its tables, and what stands before a measurement of InfluxDB or a label of Neo4j is something else.
  if (engine === 'spanner' || engine === 'dynamo' || engine === 'cosmos' || engine === 'influx' || engine === 'neo4j' || engine === 'kafka') return quoteIdent(name, engine)
  if (engine === 'firestore') return fireCollection(name)
  if (engine === 'bigquery') {
    const { project, dataset } = datasetParts(schema)
    return [...(project ? [project] : []), dataset, name].map((part) => quoteIdent(part, engine)).join('.')
  }
  return `${quoteIdent(schema, engine)}.${quoteIdent(name, engine)}`
}

/** The end of a query that wants no more than so many rows. */
export const firstRows = (count: number, engine: Engine): string => (engine === 'oracle' ? ` FETCH FIRST ${count} ROWS ONLY` : ` LIMIT ${count}`)

/**
 * Writes a value as a SQL literal that is safe whatever the server's escaping mode.
 * With `readable`, text that would run as hex is shown as an ordinary string. Only for display.
 */
export function literal(value: string | null, kind: ColumnKind, engine: Engine, readable = false): string {
  if (engine === 'redis') return redisWord(value ?? '')
  if (engine === 'elastic') return elasticLiteral(value, kind)
  if (engine === 'cassandra') return cqlLiteral(value, kind)
  if (engine === 'dynamo') return dynamoLiteral(value, kind)
  if (engine === 'cosmos') return cosmosLiteral(value, kind)
  if (engine === 'neo4j') return cypherLiteral(value, kind)
  if (engine === 'couch') return couchLiteral(value, kind)
  if (engine === 'kafka') return kafkaLiteral(value, kind)
  if (engine === 'qdrant') return qdrantLiteral(value, kind)
  if (engine === 'firestore') return fireLiteral(value, { number: 'number', text: 'string', temporal: 'timestamp', boolean: 'boolean', binary: 'bytes', json: 'map', other: '' }[kind])
  if (engine === 'influx') return influxLiteral(value, kind)
  if (engine === 'oracle') return oracleLiteral(value, kind, readable)
  if (engine === 'bigquery' || engine === 'spanner') return bigqueryLiteral(value, kind)
  if (engine === 'snowflake') return snowflakeLiteral(value, kind)
  if (engine === 'trino') return trinoLiteral(value, kind)
  if (engine === 'redshift') return redshiftLiteral(value, kind)
  if (engine === 'databricks') return databricksLiteral(value, kind)
  if (engine === 'hana') return hanaLiteral(value, kind)
  if (engine === 'db2') return db2Literal(value, kind)
  if (value === null) return engine === 'mongodb' ? 'null' : 'NULL'
  if (engine === 'mongodb') return mongoLiteral(value, { number: 'double', text: 'string', temporal: 'date', boolean: 'bool', binary: 'binary', json: 'object', other: '' }[kind])
  if (engine === 'clickhouse') {
    if (kind === 'number') {
      if (!NUMBER.test(value.trim()) && !/^[+-]?(?:nan|inf)$/i.test(value.trim())) throw new Error(`"${value}" is not a number.`)
      return value.trim()
    }
    if (kind === 'boolean' && /^(?:true|false|0|1)$/i.test(value.trim())) return /^(?:true|1)$/i.test(value.trim()) ? 'true' : 'false'
    return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\0', '\\0')}'`
  }
  if (engine === 'mysql') {
    if (kind === 'number') {
      const v = value.trim()
      if (!NUMBER.test(v)) throw new Error(`"${value}" is not a number.`)
      return v
    }
    if (kind === 'binary') {
      if (!/^0x(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as 0x followed by pairs of hex digits.')
      return value.length === 2 ? "x''" : value
    }
    if (/[\\\0]/.test(value)) {
      if (readable) return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''").replaceAll('\0', '\\0')}'`
      // Backslashes mean different things under NO_BACKSLASH_ESCAPES. Hex does not.
      const hex = Array.from(new TextEncoder().encode(value), (b) => b.toString(16).padStart(2, '0')).join('')
      return `_utf8mb4 0x${hex}`
    }
    return `'${value.replaceAll("'", "''")}'`
  }
  if (engine === 'sqlite') {
    // A SQLite column can hold any kind of value, so text in a number column is not an error.
    if (kind === 'number' && NUMBER.test(value.trim())) return value.trim()
    if (kind === 'binary' && /^0x(?:[0-9a-f]{2})*$/i.test(value)) return `x'${value.slice(2)}'`
    if (value.includes('\0')) return `CAST(x'${Array.from(new TextEncoder().encode(value), (b) => b.toString(16).padStart(2, '0')).join('')}' AS TEXT)`
    return `'${value.replaceAll("'", "''")}'`
  }
  if (engine === 'mssql') {
    if (kind === 'number') {
      if (!NUMBER.test(value.trim())) throw new Error(`"${value}" is not a number.`)
      return value.trim()
    }
    if (kind === 'binary') {
      if (!/^0x(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as 0x followed by pairs of hex digits.')
      return value
    }
    // A backslash at the end of a line joins it to the next one, even inside a string.
    if (!readable && /\\\r?\n/.test(value)) {
      let hex = ''
      for (let i = 0; i < value.length; i++) { const code = value.charCodeAt(i); hex += (code & 0xff).toString(16).padStart(2, '0') + (code >> 8).toString(16).padStart(2, '0') }
      return `CONVERT(nvarchar(max), 0x${hex})`
    }
    return `N'${value.replaceAll("'", "''")}'`
  }
  if (engine === 'duckdb') {
    if (kind === 'number') {
      if (NUMBER.test(value.trim())) return value.trim()
      if (/^[+-]?(?:nan|inf(?:inity)?)$/i.test(value.trim())) return `'${value.trim()}'::DOUBLE`
      throw new Error(`"${value}" is not a number.`)
    }
    if (kind === 'binary') {
      if (!/^0x(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as 0x followed by pairs of hex digits.')
      return `'${value.slice(2).replace(/../g, '\\x$&')}'::BLOB`
    }
    const text = `'${value.replaceAll("'", "''")}'`
    return value.includes('\0') ? `(${text.split('\0').join("' || chr(0) || '")})` : text
  }
  if (value.includes('\0')) throw new Error('PostgreSQL text cannot contain a NUL character.')
  const doubled = value.replaceAll("'", "''")
  return value.includes('\\') ? `E'${doubled.replaceAll('\\', '\\\\')}'` : `'${doubled}'`
}

/** A value of ClickHouse or BigQuery with parts, such as an array. It is shown as JSON, but is not written like that. */
export function typedLiteral(value: string | null, column: { kind: ColumnKind; type: string }, engine: Engine): string {
  if (engine === 'bigquery') return bigqueryTyped(value, column.type)
  if (engine === 'spanner') return spannerTyped(value, column.type)
  if (engine === 'trino') return trinoTyped(value, column.type)
  if (engine === 'redshift') return redshiftTyped(value, column)
  if (engine === 'databricks') return databricksTyped(value, column.type)
  if (engine === 'hana') return hanaTyped(value, column)
  if (engine === 'db2') return db2Typed(value, column)
  const plain = literal(value, column.kind, engine)
  if (engine !== 'clickhouse' || column.kind !== 'json' || value === null || /^JSON|^Object/.test(column.type)) return plain
  try { JSON.parse(value) } catch { return plain }
  return `JSONExtract(${plain}, ${literal(column.type, 'text', engine)})`
}

/** Removes passwords before a statement is written to the history file. */
export function redact(sql: string, engine?: Engine): string {
  if (engine === 'redis') return redactRedis(sql)
  if (engine === 'elastic' || engine === 'couch' || engine === 'qdrant') return redactElastic(sql)
  return sql
    // What a server connects to another one with.
    .replace(/(\bconnection\s*=?\s*)E?'(?:[^'\\]|\\.|'')*'/gi, "$1'***'")
    // MongoDB's createUser and updateUser.
    .replace(/(["']?\bpwd["']?\s*:\s*)(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/g, "$1'***'")
    .replace(/(\bidentified\s+(?:with\s+\S+\s+)?(?:by|as)\s+(?:password\s+)?)(?:'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*")/gi, "$1'***'")
    .replace(/((?:\b|_)(?:password|secret\s*=)\s*(?:=\s*|\(\s*)?)(?:[EN]?'(?:[^'\\]|\\.|'')*'|N?'(?:[^']|'')*'|"(?:[^"\\]|\\.|"")*")/gi, "$1'***'")
}

/** Whether every statement is a change of rows that can be taken back, or only a read. */
export function rehearsable(script: string, engine: Engine): boolean {
  if (!isRelational(engine)) return false
  const all = splitStatements(script, engine).map((s) => judge(s.sql, engine))
  return all.length > 0 && all.length <= 50 && all.some((j) => j.effect === 'write') && all.every((j) => j.effect === 'read' || (j.effect === 'write' && /^(?:INSERT|UPDATE|DELETE|MERGE|REPLACE|WITH)$/.test(j.verb)))
}
