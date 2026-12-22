import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { open, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { log } from './log'

/** A JSON file that is replaced in one step, so a crash cannot leave it half written. */
export class JsonFile<T> {
  private value: T
  private tail: Promise<void> = Promise.resolve()

  constructor(
    private readonly path: string,
    fallback: T,
    accept: (raw: unknown) => T,
  ) {
    mkdirSync(dirname(path), { recursive: true })
    this.value = fallback
    if (!existsSync(path)) return
    try {
      chmodSync(path, 0o600)
      this.value = accept(JSON.parse(readFileSync(path, 'utf8')))
    } catch (error) {
      // Keep the damaged file so that nothing the user saved is destroyed.
      const aside = `${path}.damaged-${Date.now()}`
      renameSync(path, aside)
      log('error', `Could not read ${path}. Moved it to ${aside}. ${(error as Error).message}`)
    }
  }

  get(): T {
    return this.value
  }

  set(value: T): Promise<void> {
    this.value = value
    const write = this.tail.then(async () => {
      const temporary = `${this.path}.tmp`
      const file = await open(temporary, 'w', 0o600)
      try {
        await file.writeFile(JSON.stringify(this.value, null, 2))
        await file.sync()
      } finally {
        await file.close()
      }
      await rename(temporary, this.path)
    })
    this.tail = write.catch(() => {})
    return write
  }

  settled(): Promise<void> {
    return this.tail
  }
}

export const inFolder = (folder: string, name: string): string => join(folder, name)
