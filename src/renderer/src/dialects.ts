import { keywordCompletionSource, MSSQL, MySQL, PostgreSQL, schemaCompletionSource, SQLDialect, SQLite } from '@codemirror/lang-sql'
import type { CompletionSource } from '@codemirror/autocomplete'
import { LanguageSupport } from '@codemirror/language'
import type { DiagramKey } from '../../shared/diagram'
import { joinHints } from '../../shared/joins'
import type { Engine } from '../../shared/types'

const ClickHouse = SQLDialect.define({
  keywords: 'add after alias all alter and anti any array as asc asof attach between by case check cluster codec column comment constraint create cross cube database databases deduplicate default delete desc describe detach dictionary distinct drop else end engine ephemeral except exchange exists explain extract false fill final first following for format from full function global grant group having if ilike in index inner insert interpolate intersect interval into is join key kill last left like limit live materialize materialized modify not null nulls offset on optimize or order outer over partition paste policy populate preceding prewhere primary projection qualify query range rename replace revoke right rollup row rows sample select semi set settings show step system table tables temporary then ties to totals true truncate ttl type unbounded union update use using values view when where window with',
  types: 'Array Bool Date Date32 DateTime DateTime64 Decimal Dynamic Enum8 Enum16 FixedString Float32 Float64 Int8 Int16 Int32 Int64 Int128 Int256 IPv4 IPv6 JSON LowCardinality Map Nested Nullable String Tuple UInt8 UInt16 UInt32 UInt64 UInt128 UInt256 UUID Variant',
  backslashEscapes: true, doubleQuotedStrings: false, identifierQuotes: '`"', hashComments: true, slashComments: false, doubleDollarQuotedStrings: true, caseInsensitiveIdentifiers: false,
})

export const DIALECTS: Record<Exclude<Engine, 'mongodb' | 'redis'>, SQLDialect> = { mysql: MySQL, postgres: PostgreSQL, sqlite: SQLite, mssql: MSSQL, clickhouse: ClickHouse }

// The dialects know every reserved word of the server, and hundreds of those are never written by hand. They keep their colour, but only these are suggested.
const COMMON = new Set(`add after all alter analyze and any array as asc autoincrement auto_increment begin between bigint binary blob boolean bool by cascade case cast char check coalesce collate column comment commit concat conflict constraint
count create cross current_date current_timestamp cursor database date datetime decimal declare default delete delimiter desc describe distinct do double drop each else end engine enum except execute exists explain extract false fetch first float following for foreign from full function
grant group having identity if ignore ilike in index inner insert instead int integer intersect interval into is join json jsonb key last lateral left like limit materialized merge natural next no not nothing null nullif numeric nvarchar offset on only or order outer output over
partition pivot pragma preceding primary procedure qualify range real recursive references regexp replace restrict returning returns revoke right rollback row rows savepoint schema select sequence set show smallint sum avg min max table temporary text then time timestamp timestamptz tinyint to top trigger
true truncate unbounded union unique unsigned update use using uuid values varchar view when where window with within`.split(/\s+/))

export function sqlLanguage(engine: keyof typeof DIALECTS, schema: Record<string, string[]>, keys: DiagramKey[]): LanguageSupport {
  const dialect = DIALECTS[engine]
  const every = keywordCompletionSource(dialect, true)
  const common: CompletionSource = async (context) => {
    const found = await every(context)
    return found && engine !== 'clickhouse' ? { ...found, options: found.options.filter((o) => COMMON.has(o.label.toLowerCase())) } : found
  }
  // A statement is rarely longer than this, and reading all of a large script on every key would be slow.
  const joins: CompletionSource = (context) => {
    const before = context.state.sliceDoc(Math.max(0, context.pos - 20_000), context.pos)
    if (!keys.length || !/\b(?:join|on)\s+\w*$/i.test(before)) return null
    const hints = joinHints(before, engine, keys)
    if (!hints.length) return null
    return { from: context.pos - before.length + hints[0]!.from, options: hints.map((h, i) => ({ label: h.text, type: 'join', boost: 99 - i })) }
  }
  return new LanguageSupport(dialect.language, [
    dialect.language.data.of({ autocomplete: schemaCompletionSource({ dialect, schema }) }), dialect.language.data.of({ autocomplete: common }), dialect.language.data.of({ autocomplete: joins }),
  ])
}
