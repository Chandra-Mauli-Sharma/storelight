/** Reads the statements of a SQL file that is too large to hold in memory at once. */
import { splitStatements } from './sql'
import type { Engine } from './types'

const DELIMITER = /^[ \t]*delimiter[ \t]+(\S+)[^\n]*$/gim

export class ScriptReader {
  private rest = ''
  private delimiter = ';'
  /** Reading the same text again for every small piece would be slow, so the wait doubles for a long statement. */
  private wait = 1

  constructor(private readonly engine: Engine) {}

  /** Adds text, and returns the statements that are certainly complete. */
  push(text: string): string[] {
    this.rest += text
    if (this.rest.length < this.wait) return []
    return this.take(false)
  }
  end(): string[] {
    return this.take(true)
  }

  private take(last: boolean): string[] {
    const lead = this.delimiter === ';' ? '' : `DELIMITER ${this.delimiter}\n`
    const script = lead + this.rest
    const found = splitStatements(script, this.engine)
    // The last one may go on in the next piece of the file.
    const done = last ? found : found.slice(0, -1)
    if (last) this.rest = ''
    else if (done.length) {
      const next = found.at(-1)!
      if (this.engine === 'mysql') {
        // DELIMITER is only a command between statements, never inside one.
        let at = lead.length
        for (const s of found) {
          for (const command of script.slice(at, s.start).matchAll(DELIMITER)) this.delimiter = command[1]!
          at = s.end
        }
      }
      this.rest = script.slice(next.start)
    }
    this.wait = done.length ? 1 : this.rest.length * 2
    return done.map((s) => s.sql)
  }
}

/** Why a file must not be run into `database`, or null when nothing speaks against this statement. */
export function restoreObjection(sql: string, database: string, engine: Engine): string | null {
  if (/^\\/.test(sql) || /^copy\s[\s\S]*\sfrom\s+stdin/i.test(sql)) return 'This file was written for the psql program.'
  if (engine === 'mssql') {
    const [, verb, name] = /^(use|(?:create|alter|drop)\s+database(?:\s+if\s+exists)?)\s+(\[(?:[^\]]|\]\])+\]|[^\s;]+)/i.exec(sql.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '')) ?? []
    if (!verb) return null
    const plain = name!.startsWith('[') ? name!.slice(1, -1).replaceAll(']]', ']') : name!
    if (!/^use/i.test(verb)) return `This file makes, changes or deletes the database ${plain}. Remove that part, and restore it into a database that exists.`
    return plain.toLowerCase() === database.toLowerCase() ? null : `This file is for the database ${plain}, not ${database}.`
  }
  if (engine === 'oracle') {
    const [, what] = /^(?:alter\s+session\s+set\s+(current_schema)|(?:create|alter|drop)\s+(user|pluggable\s+database)|(conn(?:ect)?)\b)/i.exec(sql.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, ''))?.filter(Boolean) ?? []
    return what ? 'This file makes accounts or goes to a schema of its own choice, so it is not for one schema. Remove that part, or run it in a query tab.' : null
  }
  if (engine === 'clickhouse') {
    const bare = sql.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '')
    if (/^(?:use\b|(?:create|drop|attach|detach|rename)\s+database\b)/i.test(bare)) return 'This file makes, changes or goes to a database of its own choice. Remove that part, and restore it into a database that exists.'
    return /^(?:create|alter|drop)\s+(?:user|role|quota|row\s+policy|settings\s+profile)\b|^(?:grant|revoke|system)\b/i.test(bare) ? 'This file changes accounts or the server itself, which a file for one database should not do.' : null
  }
  if (engine !== 'mysql') return null
  // mysqldump hides some commands in comments that MySQL runs.
  const bare = sql.replace(/^\/\*M?!\d*\s*/, '').replace(/\/\*[\s\S]*?\*\//g, ' ')
  const named = /^(use|create\s+(?:database|schema)|drop\s+(?:database|schema))\s+(?:if\s+(?:not\s+)?exists\s+)?(?:`((?:[^`]|``)+)`|([^\s;*]+))/i.exec(bare)
  if (!named) return null
  const name = (named[2] ?? named[3]!).replaceAll('``', '`')
  if (/^drop/i.test(named[1]!)) return `This file deletes the database ${name}.`
  return name === database ? null : `This file is for the database ${name}, not ${database}.`
}
