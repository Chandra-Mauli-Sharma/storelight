/** Chooses a table for the rows of a file, from every value in it. */
import { newColumn, type ColumnDraft, type TableDraft } from './ddl'
import type { Engine } from './types'

const WHOLE = /^-?(?:0|[1-9]\d*)$/
const DECIMAL = /^-?(?:0|[1-9]\d*)\.\d+$/
const FLOAT = /^-?\d+(?:\.\d+)?e[+-]?\d+$/i
const DAY = /^\d{4}-(\d\d)-(\d\d)$/
const MOMENT = /^(\d{4}-\d\d-\d\d)[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(\.\d{1,6})?)?(Z|[+-]\d\d:?\d\d)?$/

const isDay = (text: string): boolean => {
  if (!DAY.test(text) || text < '1000') return false
  const at = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(text)
}

type Kind = 'whole' | 'decimal' | 'float' | 'bool' | 'day' | 'moment' | 'zoned' | 'json' | 'text'

class Column {
  private readonly kinds = new Set<Kind>()
  private digits = 0
  private scale = 0
  private longest = 0
  private fraction = false
  /** Has more than thousandths of a second. */
  private exact = false
  private objects = false
  /** How many numbers each value lists, or 0 when one is no list of as many numbers. */
  private numbers: number | null = null
  missing = false
  /** ClickHouse turns dates outside of these years into other ones. */
  private far = false
  /** Every value so far, while they are all different. */
  private seen: Set<string> | null = new Set()

  add(value: string | null): void {
    if (value === null) { this.missing = true; return }
    this.longest = Math.max(this.longest, value.length)
    if (this.seen?.has(value)) this.seen = null
    else this.seen?.add(value)
    this.kinds.add(this.kindOf(value))
  }

  private kindOf(value: string): Kind {
    if (WHOLE.test(value) || DECIMAL.test(value)) {
      const [whole, part = ''] = value.replace('-', '').split('.')
      this.digits = Math.max(this.digits, whole!.length)
      this.scale = Math.max(this.scale, part.length)
      return part ? 'decimal' : 'whole'
    }
    if (FLOAT.test(value)) return 'float'
    if (/^(?:true|false)$/i.test(value)) return 'bool'
    if (DAY.test(value.slice(0, 10)) && (value < '1900' || value >= '2299')) this.far = true
    if (isDay(value)) return 'day'
    const moment = MOMENT.exec(value)
    if (moment && isDay(moment[1]!)) {
      if (moment[2]) this.fraction = true
      if (/\.\d{3}\d*[1-9]/.test(value)) this.exact = true
      return moment[3] ? 'zoned' : 'moment'
    }
    if (/^[[{]/.test(value)) {
      try {
        const list = JSON.parse(value) as unknown
        if (value.includes('{')) this.objects = true
        const size = Array.isArray(list) && list.every((n) => typeof n === 'number') ? list.length : 0
        this.numbers = this.numbers === null || this.numbers === size ? size : 0
        return 'json'
      } catch { /* ordinary text */ }
    }
    return 'text'
  }

  get kind(): Kind {
    const kinds = [...this.kinds]
    const only = (...allowed: Kind[]): boolean => kinds.length > 0 && kinds.every((k) => allowed.includes(k))
    if (only('whole')) return this.digits <= 18 ? 'whole' : 'decimal'
    if (only('whole', 'decimal')) return this.digits + this.scale <= 60 && this.scale <= 30 ? 'decimal' : 'text'
    if (only('whole', 'decimal', 'float')) return 'float'
    if (only('day', 'moment')) return kinds.includes('moment') ? 'moment' : 'day'
    return kinds.length === 1 ? kinds[0]! : 'text'
  }

  /** Can identify a row. */
  get key(): boolean {
    return this.kind === 'whole' && this.seen !== null && this.seen.size > 0 && !this.missing
  }

  type(engine: Engine, wide: boolean): string {
    const my = engine === 'mysql'
    const lite = engine === 'sqlite'
    if (engine === 'mongodb') {
      switch (this.kind) {
        case 'whole': return this.digits > 9 ? 'long' : 'int'
        case 'decimal': return this.digits + this.scale > 15 ? 'decimal' : 'double'
        case 'float': return 'double'
        case 'bool': return 'bool'
        case 'day': case 'moment': case 'zoned': return 'date'
        case 'json': return 'object'
        default: return 'string'
      }
    }
    if (engine === 'elastic') {
      switch (this.kind) {
        case 'whole': return 'long'
        case 'decimal': case 'float': return 'double'
        case 'bool': return 'boolean'
        case 'day': case 'moment': case 'zoned': return 'date'
        // Any field can hold a list. What is inside an object, the server finds out from the first document.
        case 'json': return this.objects ? 'object' : 'keyword'
        default: return 'text, keyword'
      }
    }
    if (engine === 'clickhouse') {
      switch (this.kind) {
        case 'whole': return 'Int64'
        case 'decimal': return `Decimal(${Math.min(76, this.digits + this.scale + 4)}, ${this.scale})`
        case 'float': return 'Float64'
        case 'bool': return 'Bool'
        case 'day': return this.far ? 'String' : 'Date32'
        case 'moment': return this.far ? 'String' : `DateTime64(${this.fraction ? 6 : 0})`
        case 'zoned': return this.far ? 'String' : `DateTime64(${this.fraction ? 6 : 0}, 'UTC')`
        default: return 'String'
      }
    }
    if (engine === 'spanner') {
      switch (this.kind) {
        case 'whole': return 'INT64'
        case 'decimal': return this.digits <= 29 && this.scale <= 9 ? 'NUMERIC' : 'STRING(MAX)'
        case 'float': return 'FLOAT64'
        case 'bool': return 'BOOL'
        case 'day': return 'DATE'
        case 'zoned': return 'TIMESTAMP'
        case 'json': return 'JSON'
        // It has no moment without a time zone.
        default: return 'STRING(MAX)'
      }
    }
    if (engine === 'bigquery') {
      switch (this.kind) {
        case 'whole': return 'INT64'
        // NUMERIC has room for 29 digits before the point and 9 after it.
        case 'decimal': return this.digits <= 29 && this.scale <= 9 ? 'NUMERIC' : this.digits <= 38 && this.scale <= 38 ? 'BIGNUMERIC' : 'STRING'
        case 'float': return 'FLOAT64'
        case 'bool': return 'BOOL'
        case 'day': return 'DATE'
        case 'moment': return 'DATETIME'
        case 'zoned': return 'TIMESTAMP'
        case 'json': return 'JSON'
        default: return 'STRING'
      }
    }
    if (engine === 'databricks') {
      switch (this.kind) {
        case 'whole': return 'bigint'
        case 'decimal': return this.digits + this.scale > 38 ? 'string' : `decimal(38,${this.scale})`
        case 'float': return 'double'
        case 'bool': return 'boolean'
        case 'day': return 'date'
        case 'moment': return 'timestamp_ntz'
        case 'zoned': return 'timestamp'
        case 'json': return 'variant'
        default: return 'string'
      }
    }
    if (engine === 'db2') {
      switch (this.kind) {
        case 'whole': return 'BIGINT'
        case 'decimal': return this.digits + this.scale > 31 ? 'DECFLOAT(34)' : `DECIMAL(31,${this.scale})`
        case 'float': return 'DOUBLE'
        case 'bool': return 'BOOLEAN'
        case 'day': return 'DATE'
        case 'moment': return 'TIMESTAMP'
        case 'json': return 'CLOB(2M)'
        // A length counts bytes, and it has no type for a moment with its zone.
        default: return this.longest > 2000 ? 'CLOB(2M)' : this.longest > 250 ? 'VARCHAR(8000)' : 'VARCHAR(1000)'
      }
    }
    if (engine === 'hana') {
      switch (this.kind) {
        case 'whole': return 'BIGINT'
        case 'decimal': return this.digits + this.scale > 38 ? 'NVARCHAR(5000)' : `DECIMAL(38,${this.scale})`
        case 'float': return 'DOUBLE'
        case 'bool': return 'BOOLEAN'
        case 'day': return 'DATE'
        case 'moment': return 'TIMESTAMP'
        case 'json': return 'NCLOB'
        // It has no type for a moment with its zone.
        default: return this.longest > 5000 ? 'NCLOB' : this.longest > 500 ? 'NVARCHAR(5000)' : 'NVARCHAR(500)'
      }
    }
    if (engine === 'redshift') {
      switch (this.kind) {
        case 'whole': return 'bigint'
        case 'decimal': return this.digits + this.scale > 38 ? 'varchar(max)' : `numeric(38,${this.scale})`
        case 'float': return 'double precision'
        case 'bool': return 'boolean'
        case 'day': return 'date'
        case 'moment': return 'timestamp'
        case 'zoned': return 'timestamptz'
        case 'json': return 'super'
        default: return 'varchar(max)'
      }
    }
    if (engine === 'snowflake') {
      switch (this.kind) {
        case 'whole': return 'NUMBER(38,0)'
        case 'decimal': return this.digits + this.scale <= 38 && this.scale <= 37 ? `NUMBER(38,${this.scale})` : 'VARCHAR'
        case 'float': return 'FLOAT'
        case 'bool': return 'BOOLEAN'
        case 'day': return 'DATE'
        case 'moment': return 'TIMESTAMP_NTZ'
        case 'zoned': return 'TIMESTAMP_TZ'
        case 'json': return 'VARIANT'
        default: return 'VARCHAR'
      }
    }
    if (engine === 'trino') {
      switch (this.kind) {
        case 'whole': return 'bigint'
        case 'decimal': return this.digits + this.scale > 38 ? 'varchar' : `decimal(38,${this.scale})`
        case 'float': return 'double'
        case 'bool': return 'boolean'
        case 'day': return 'date'
        case 'moment': return `timestamp(${this.fraction ? 6 : 3})`
        case 'zoned': return `timestamp(${this.fraction ? 6 : 3}) with time zone`
        // Few of the places that it writes to can keep JSON.
        default: return 'varchar'
      }
    }
    if (engine === 'duckdb') {
      switch (this.kind) {
        case 'whole': return 'bigint'
        case 'decimal': return this.digits + this.scale > 38 ? 'varchar' : `decimal(${Math.min(38, this.digits + this.scale + 4)},${this.scale})`
        case 'float': return 'double'
        case 'bool': return 'boolean'
        case 'day': return 'date'
        case 'moment': return 'timestamp'
        case 'zoned': return 'timestamptz'
        case 'json': return 'json'
        default: return 'varchar'
      }
    }
    if (engine === 'cosmos') return ({ whole: 'number', decimal: 'number', float: 'number', bool: 'boolean', json: 'object' } as Record<string, string>)[this.kind ?? ''] ?? 'string'
    if (engine === 'dynamo') return ({ whole: 'number', decimal: 'number', float: 'number', bool: 'boolean', json: 'map' } as Record<string, string>)[this.kind ?? ''] ?? 'string'
    if (engine === 'neo4j') return ({ whole: 'integer', decimal: 'float', float: 'float', bool: 'boolean', day: 'date', moment: 'local datetime', zoned: 'zoned datetime' } as Record<string, string>)[this.kind ?? ''] ?? 'string'
    if (engine === 'couch') return ({ whole: 'number', decimal: 'number', float: 'number', bool: 'boolean', day: 'date', moment: 'date', zoned: 'date', json: 'object' } as Record<string, string>)[this.kind ?? ''] ?? 'string'
    if (engine === 'kafka') return ({ whole: 'number', decimal: 'number', float: 'number', bool: 'boolean', json: 'json' } as Record<string, string>)[this.kind ?? ''] ?? 'text'
    if (engine === 'qdrant') return this.kind === 'json' ? (this.objects ? 'object' : this.numbers ? `vector(${this.numbers})` : 'array') : ({ whole: 'integer', decimal: 'float', float: 'float', bool: 'boolean', day: 'date', moment: 'date', zoned: 'date' } as Record<string, string>)[this.kind ?? ''] ?? 'string'
    if (engine === 'firestore') return ({ whole: 'number', decimal: 'number', float: 'number', bool: 'boolean', day: 'timestamp', moment: 'timestamp', zoned: 'timestamp', json: 'map' } as Record<string, string>)[this.kind ?? ''] ?? 'string'
    if (engine === 'influx') return ({ whole: 'integer', decimal: 'float', float: 'float', bool: 'boolean', day: 'time', moment: 'time', zoned: 'time' } as Record<string, string>)[this.kind ?? ''] ?? (this.kind !== 'json' && this.longest <= 60 ? 'tag' : 'string')
    if (engine === 'cassandra') {
      switch (this.kind) {
        case 'whole': return 'bigint'
        case 'decimal': return 'decimal'
        case 'float': return 'double'
        case 'bool': return 'boolean'
        case 'day': return 'date'
        case 'moment': case 'zoned': return this.exact ? 'text' : 'timestamp'
        default: return 'text'
      }
    }
    if (engine === 'oracle') {
      const words = this.longest <= 255 ? 'varchar2(255 char)' : this.longest <= 1000 ? 'varchar2(1000 char)' : 'clob'
      switch (this.kind) {
        case 'whole': return 'number(19)'
        case 'decimal': return this.digits + this.scale > 38 ? words : `number(${Math.min(38, this.digits + this.scale + 4)},${this.scale})`
        case 'float': return 'binary_double'
        case 'bool': return 'number(1)'
        case 'day': return 'date'
        case 'moment': return this.fraction ? 'timestamp(6)' : 'date'
        case 'zoned': return 'timestamp(6) with time zone'
        case 'json': return 'clob'
        default: return words
      }
    }
    if (engine === 'mssql') {
      switch (this.kind) {
        case 'whole': return 'bigint'
        case 'decimal': return this.digits + this.scale > 38 ? 'nvarchar(255)' : `decimal(${Math.min(38, this.digits + this.scale + 4)},${this.scale})`
        case 'float': return 'float'
        case 'bool': return 'bit'
        case 'day': return 'date'
        case 'moment': return 'datetime2'
        case 'zoned': return 'datetimeoffset'
        default: return this.kind === 'text' && this.longest <= 255 ? 'nvarchar(255)' : 'nvarchar(max)'
      }
    }
    switch (this.kind) {
      case 'whole': return lite ? 'integer' : 'bigint'
      // SQLite rounds long decimals, so those stay text there.
      case 'decimal': return my ? `decimal(${Math.min(65, this.digits + this.scale + 4)},${this.scale})` : lite && this.digits + this.scale > 15 ? 'text' : 'numeric'
      case 'float': return my ? 'double' : lite ? 'real' : 'double precision'
      case 'bool': return my ? 'tinyint(1)' : 'boolean'
      case 'day': return 'date'
      case 'moment': return engine === 'postgres' ? 'timestamp' : this.fraction && my ? 'datetime(6)' : 'datetime'
      case 'zoned': return engine === 'postgres' ? 'timestamptz' : my ? 'varchar(255)' : 'text'
      case 'json': return engine === 'postgres' ? 'jsonb' : 'json'
      default: return !my ? 'text' : this.longest <= 255 && !wide ? 'varchar(255)' : 'longtext'
    }
  }
}

export class TableGuess {
  private readonly columns: Column[]
  constructor(private readonly names: string[], private readonly engine: Engine) {
    this.columns = names.map(() => new Column())
  }
  add(rows: (string | null)[][]): void {
    for (const row of rows) for (const [i, column] of this.columns.entries()) column.add(row[i] ?? null)
  }
  /** Which columns hold true and false, that most databases store as 1 and 0. */
  get booleans(): boolean[] {
    return this.columns.map((c) => c.kind === 'bool' && !['postgres', 'mongodb', 'clickhouse', 'duckdb', 'elastic', 'cassandra', 'dynamo', 'cosmos', 'bigquery', 'snowflake', 'trino', 'influx', 'couch', 'neo4j', 'firestore', 'qdrant', 'kafka', 'spanner', 'redshift', 'databricks', 'hana', 'db2'].includes(this.engine))
  }
  /** Rows can only be edited later when something identifies them, so the table always gets a key. */
  draft(name: string): TableDraft {
    const own = this.names.findIndex((n, i) => /^(?:id|_id|uid|key)$/i.test(n) && this.columns[i]!.key)
    const columns = this.columns.map((c, i): ColumnDraft => ({
      ...newColumn(this.engine), name: this.names[i]!, type: c.type(this.engine, this.columns.length > 40), nullable: i !== own && (this.engine !== 'clickhouse' || c.missing), primaryKey: i === own && this.engine !== 'bigquery' && this.engine !== 'trino' && this.engine !== 'influx' && this.engine !== 'couch' && this.engine !== 'firestore' && this.engine !== 'neo4j' && this.engine !== 'qdrant' && this.engine !== 'kafka',
    }))
    // BigQuery and Trino do not number rows, and do not check a key. Elasticsearch gives every document an _id itself.
    // The key of a ClickHouse table does not tell its rows apart, so one that is made up would be of no use.
    if (own < 0 && this.engine !== 'clickhouse' && this.engine !== 'elastic' && this.engine !== 'bigquery' && this.engine !== 'trino' && this.engine !== 'influx' && this.engine !== 'couch' && this.engine !== 'firestore' && this.engine !== 'neo4j' && this.engine !== 'qdrant' && this.engine !== 'kafka') {
      const taken = new Set(this.names.map((n) => n.toLowerCase()))
      let key = 'id'
      while (taken.has(key)) key = `row_${key}`
      columns.unshift({ ...newColumn(this.engine), name: key, type: this.engine === 'sqlite' ? 'integer' : this.engine === 'cassandra' ? 'uuid' : this.engine === 'dynamo' || this.engine === 'cosmos' ? 'string' : this.engine === 'oracle' ? 'number(19)' : this.engine === 'snowflake' ? 'NUMBER(38,0)' : this.engine === 'spanner' ? 'INT64' : 'bigint', nullable: false, primaryKey: true, autoIncrement: true })
    }
    return { name, columns, indexes: [], keys: [] }
  }
}

/** Names for new columns: none empty, too long or used twice. */
export function columnNames(raw: (string | null)[]): string[] {
  const taken = new Set<string>()
  return raw.map((given, i) => {
    const base = (given ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, 50) || `column_${i + 1}`
    let name = base
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}_${n}`
    taken.add(name.toLowerCase())
    return name
  })
}

/** Whether the first row names the columns: every name is there once, and none looks like a value. */
export function hasHeader(rows: (string | null)[][]): boolean {
  const [first, ...rest] = rows
  if (!first) return false
  const names = first.map((v) => (v ?? '').trim())
  const value = (v: string): boolean => FLOAT.test(v) || DECIMAL.test(v) || WHOLE.test(v) || MOMENT.test(v) || isDay(v) || /^(?:true|false)$/i.test(v)
  if (names.every((n) => !n)) return false
  // Years are often used as names, as in a sheet with a column for each of them.
  if (names.some((n) => value(n) && !/^(?:19|20)\d\d$/.test(n))) return false
  if (names.length === 1 && rest.length > 0 && rest.every((r) => r[0] !== null && r[0] !== undefined && !value(r[0]) && r[0].length > 0) && new Set(rows.map((r) => r[0]!.length)).size === 1) return false
  return new Set(names.filter(Boolean)).size === names.filter(Boolean).length
}
