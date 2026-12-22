import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

let file: string | null = null

export function startLog(folder: string): void {
  mkdirSync(folder, { recursive: true })
  file = join(folder, 'main.log')
  try {
    if (statSync(file).size > 2_000_000) renameSync(file, `${file}.1`)
  } catch {
    // There is no log yet.
  }
}

/** Never pass SQL, values or credentials here. */
export function log(level: 'info' | 'warn' | 'error', message: string): void {
  const line = `${new Date().toISOString()} ${level} ${message}\n`
  if (level === 'error') process.stderr.write(line)
  try {
    if (file) appendFileSync(file, line, { mode: 0o600 })
  } catch {
    // Logging must never break the app.
  }
}
