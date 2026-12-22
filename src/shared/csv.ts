export type CsvRow = (string | null)[]
export const CSV_SEPARATORS = [',', ';', '\t', '|'] as const

/** Reads CSV in pieces, so a file of any size fits in memory. An empty field without quotes is NULL. */
export class CsvReader {
  private field = ''
  private row: CsvRow = []
  private state: 'start' | 'plain' | 'quoted' | 'closing' = 'start'
  /** The last character of a piece was a carriage return, so a line feed that follows belongs to it. */
  private afterReturn = false

  constructor(private readonly separator: string) {}

  private endField(): void {
    this.row.push(this.state === 'start' ? null : this.field)
    this.field = ''
    this.state = 'start'
  }

  push(text: string): CsvRow[] {
    const done: CsvRow[] = []
    for (const ch of text) {
      if (this.afterReturn) {
        this.afterReturn = false
        if (ch === '\n') continue
      }
      if (this.state === 'quoted') {
        if (ch === '"') this.state = 'closing'
        else this.field += ch
      } else if (ch === '"' && this.state === 'closing') {
        this.field += ch
        this.state = 'quoted'
      } else if (ch === '"' && this.state === 'start') this.state = 'quoted'
      else if (ch === this.separator) this.endField()
      else if (ch === '\n' || ch === '\r') {
        this.afterReturn = ch === '\r'
        // A blank line is not a row.
        if (this.row.length || this.state !== 'start') {
          this.endField()
          done.push(this.row)
          this.row = []
        }
      } else {
        this.field += ch
        this.state = 'plain'
      }
    }
    return done
  }

  /** Returns the last row when the file does not end with a line break. */
  end(): CsvRow[] {
    if (this.state === 'quoted') throw new Error('The file ends inside a quoted value. A closing quote is missing.')
    if (!this.row.length && this.state === 'start') return []
    this.endField()
    const last = this.row
    this.row = []
    return [last]
  }
}

export function readCsv(text: string, separator: string): CsvRow[] {
  const reader = new CsvReader(separator)
  return [...reader.push(text), ...reader.end()]
}

/** Picks the separator that splits the first lines into the most columns, the same number on each. */
export function guessSeparator(sample: string): string {
  let best: string = ','
  let most = 1
  for (const separator of CSV_SEPARATORS) {
    const rows = new CsvReader(separator).push(sample).slice(0, 20)
    const width = rows[0]?.length ?? 0
    if (width > most && rows.every((r) => r.length === width)) {
      best = separator
      most = width
    }
  }
  return best
}

/** Pairs each file column with the table column of the same name, ignoring case, spaces and punctuation. */
export function matchColumns(fileColumns: string[], tableColumns: string[]): (string | null)[] {
  const plain = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  const free = new Set(tableColumns)
  return fileColumns.map((name) => {
    const found = [...free].find((c) => c === name) ?? [...free].find((c) => plain(c) === plain(name) && plain(c) !== '')
    if (found === undefined) return null
    free.delete(found)
    return found
  })
}
