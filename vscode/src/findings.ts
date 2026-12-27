import { CHANGE_ENGINES, checkChange, guessEngine, type ChangeEngine, type ChangeFinding } from '../../src/shared/changeCheck'

/** One finding as an editor shows it: where, how serious, and what to say. Lines and columns count from 0. */
export interface Mark {
  line: number
  from: number
  to: number
  /** `stop` is something that loses data or stops an app, `warn` something to look at. */
  level: ChangeFinding['level']
  rule: string
  message: string
}

export const engineOf = (setting: string, text: string): ChangeEngine => ((CHANGE_ENGINES as readonly string[]).includes(setting) ? (setting as ChangeEngine) : guessEngine(text))

/** Reads a SQL file as `storelight check` does, and says where to underline. */
export function marks(text: string, setting = 'auto'): Mark[] {
  const lines = text.split(/\r?\n/)
  return checkChange(text, engineOf(setting, text)).map((f) => {
    const at = Math.min(Math.max(f.line - 1, 0), lines.length - 1)
    const line = lines[at] ?? ''
    const from = line.length - line.trimStart().length
    return { line: at, from, to: Math.max(line.trimEnd().length, from + 1), level: f.level, rule: f.rule, message: `${f.title}. ${f.why}${f.better ? ` Safer: ${f.better}` : ''}` }
  })
}

/** The comment that allows one rule for the statement below it, with the indent of that line. */
export function allowLine(text: string, line: number, rule: string): string {
  const at = text.split(/\r?\n/)[line] ?? ''
  return `${at.slice(0, at.length - at.trimStart().length)}-- storelight: allow ${rule}\n`
}
