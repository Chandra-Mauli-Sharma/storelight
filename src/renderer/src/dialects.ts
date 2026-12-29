import { StandardSQL, keywordCompletionSource, MSSQL, MySQL, PLSQL, PostgreSQL, SQLDialect, SQLite } from '@codemirror/lang-sql'
import type { CompletionContext, CompletionSource } from '@codemirror/autocomplete'
import { LanguageSupport } from '@codemirror/language'
import type { DiagramKey } from '../../shared/diagram'
import { entityHints, missingSchemas, type Catalog, type KnownTable } from '../../shared/entities'
import { joinHints } from '../../shared/joins'
import type { Engine } from '../../shared/types'

const ClickHouse = SQLDialect.define({
  keywords: 'add after alias all alter and anti any array as asc asof attach between by case check cluster codec column comment constraint create cross cube database databases deduplicate default delete desc describe detach dictionary distinct drop else end engine ephemeral except exchange exists explain extract false fill final first following for format from full function global grant group having if ilike in index inner insert interpolate intersect interval into is join key kill last left like limit live materialize materialized modify not null nulls offset on optimize or order outer over partition paste policy populate preceding prewhere primary projection qualify query range rename replace revoke right rollup row rows sample select semi set settings show step system table tables temporary then ties to totals true truncate ttl type unbounded union update use using values view when where window with',
  types: 'Array Bool Date Date32 DateTime DateTime64 Decimal Dynamic Enum8 Enum16 FixedString Float32 Float64 Int8 Int16 Int32 Int64 Int128 Int256 IPv4 IPv6 JSON LowCardinality Map Nested Nullable String Tuple UInt8 UInt16 UInt32 UInt64 UInt128 UInt256 UUID Variant',
  backslashEscapes: true, doubleQuotedStrings: false, identifierQuotes: '`"', hashComments: true, slashComments: false, doubleDollarQuotedStrings: true, caseInsensitiveIdentifiers: false,
})

const DuckDB = SQLDialect.define({
  keywords: 'add all alter analyze and anti any array as asc asof attach begin between by cascade case cast check checkpoint collate column comment commit conflict constraint copy create cross cube current_date current_timestamp cte database default delete desc describe detach distinct do drop else end escape except exclude execute exists explain export extension extract false fetch filter first following for foreign from full function generated glob group grouping having if ignore ilike import in index inner insert install intersect interval into is join key lambda last lateral left like limit load macro materialized merge natural not nothing null nulls offset on or order outer over partition pivot positional pragma preceding prepare primary qualify range recursive references rename replace reset respect returning right rollback rollup row rows sample schema select semi sequence set sets show similar summarize table tablesample temp temporary then to transaction trigger true truncate type unbounded union unique unnest unpivot update use using vacuum values view when where window with within',
  types: 'bigint bignum bit blob boolean char date decimal double enum float geometry hugeint integer int json list map numeric real smallint struct text time timestamp timestamptz tinyint ubigint uhugeint uinteger union usmallint utinyint uuid varchar',
  doubleDollarQuotedStrings: true, doubleQuotedStrings: false, identifierQuotes: '"', slashComments: true, caseInsensitiveIdentifiers: true,
})

const BigQuery = SQLDialect.define({
  keywords: 'all alter and any array as asc assert at begin between by call case cast clone cluster coalesce column commit contains create cross cube current_date current_datetime current_timestamp declare default delete desc description distinct drop else elseif end enforced except exception execute exists export extract false fetch first following for foreign from full function group grouping having if ignore immediate in inner insert intersect interval into is join key last lateral left like limit load loop materialized matched merge natural not null nulls of offset on options or order ordinal outer over partition pivot preceding primary procedure qualify raise range recursive references rename repeat replace respect return returns revoke right rollback rollup row rows safe_cast schema select set sets snapshot some system_time table tablesample temp then to transaction true truncate unbounded union unnest unpivot until update using values view when where while window with within',
  types: 'array bignumeric bool bytes date datetime float64 geography int64 interval json numeric range string struct time timestamp',
  builtin: 'abs any_value approx_count_distinct approx_quantiles array_agg array_concat array_length array_to_string avg ceil concat corr count countif date_add date_diff date_sub date_trunc datetime_diff datetime_trunc dense_rank ends_with farm_fingerprint first_value floor format format_date format_timestamp from_hex generate_array generate_date_array generate_uuid greatest ifnull json_query json_value lag last_value lead least length logical_and logical_or lower lpad max min mod ntile nullif parse_date parse_json parse_timestamp percentile_cont pow rank regexp_contains regexp_extract regexp_replace round row_number rpad safe_divide safe_offset session_user sha256 split sqrt starts_with stddev string_agg strpos substr sum timestamp_add timestamp_diff timestamp_micros timestamp_millis timestamp_seconds timestamp_sub timestamp_trunc to_hex to_json to_json_string trim unix_millis unix_seconds upper variance',
  backslashEscapes: true, doubleQuotedStrings: true, identifierQuotes: '`', hashComments: true, slashComments: false, caseInsensitiveIdentifiers: true,
})

/** The words for tables come on top of those of BigQuery, which speaks the same language otherwise. */
const Spanner = SQLDialect.define({
  ...BigQuery.spec, keywords: `${BigQuery.spec.keywords} check constraint foreign identity index interleave null_filtered parent references sequence storing stored unique view graph match`, types: `${BigQuery.spec.types} float32 max tokenlist uuid`, builtin: `${BigQuery.spec.builtin} pending_commit_timestamp get_next_sequence_value bit_reverse new_uuid search tokenize_fulltext`,
})

const Snowflake = SQLDialect.define({
  keywords: 'all alter and any as asc asof at before begin between by call case cast clone cluster column comment commit connect copy create cross cube current_date current_role current_schema current_timestamp current_user current_warehouse database declare default delete desc describe distinct do drop dynamic else elseif end except exception execute exists explain false fetch file first flatten following for foreign format from full function grant group having ilike immediate in increment inner insert integration intersect into is join key language last lateral left let like limit list local masking match_recognize matched materialized merge minus natural not null nulls offset on or order outer over overwrite partition pattern pipe pivot preceding primary procedure qualify range recluster references regexp rename replace resultset return returns revoke right rlike role rollback rollup row rows sample schema secure select sequence set sets show stage start stream swap table tablesample tag task temporary then to transaction transient trigger true truncate unbounded undrop union unique unpivot unset update use using values view warehouse when where while window with within',
  types: 'array bigint binary boolean char date datetime decfloat decimal double float geography geometry int integer map number numeric object real smallint string text time timestamp timestamp_ltz timestamp_ntz timestamp_tz tinyint varbinary varchar variant vector',
  builtin: 'abs any_value approx_count_distinct array_agg array_construct array_contains array_size arrayagg avg ceil coalesce concat contains convert_timezone count count_if dateadd datediff date_part date_trunc dayname decode dense_rank div0 endswith equal_null first_value floor get get_ddl get_path greatest hash iff ifnull initcap is_null_value lag last_value lead least left len length listagg lower max md5 median min mod monthname nullif nvl nvl2 object_agg object_construct object_keys parse_json percentile_cont position rank ratio_to_report regexp_replace regexp_substr replace round row_number split split_part startswith sum sysdate to_char to_date to_json to_number to_timestamp to_varchar to_variant trim try_cast try_parse_json try_to_date try_to_number try_to_timestamp typeof uniform upper uuid_string year zeroifnull',
  backslashEscapes: true, doubleQuotedStrings: false, identifierQuotes: '"', hashComments: false, slashComments: true, doubleDollarQuotedStrings: true, caseInsensitiveIdentifiers: true,
})

const Trino = SQLDialect.define({
  keywords: 'add all alter analyze and any array as asc at begin between by call case cast catalogs column columns comment commit create cross cube current current_catalog current_date current_role current_schema current_time current_timestamp current_user data deallocate default define delete deny desc describe distinct drop else empty end escape except execute exists explain extract false fetch filter first following for format from full function functions grant group grouping having if ignore immediate in inner input insert intersect interval into is join json_array json_exists json_object json_query json_table json_value last lateral left like limit listagg localtime localtimestamp loop match_recognize matched materialized measures merge natural next not null nullif nulls offset on or order ordinality outer output over overflow partition partitions pattern preceding prepare range recursive refresh rename replace reset respect return returns revoke right role rollback rollup row rows schema schemas security select session set sets show skip some start stats table tables tablesample then to transaction trim true truncate try try_cast type uescape unbounded union unnest until update use using values version view when where while window with within without zone',
  types: 'bigint boolean char date decimal double geometry hyperloglog int integer ipaddress json map number real row smallint time timestamp tinyint uuid varbinary varchar',
  builtin: 'abs any_match approx_distinct approx_percentile arbitrary array_agg array_join array_sort at_timezone avg cardinality ceil coalesce concat contains corr count count_if cume_dist date_add date_diff date_format date_parse date_trunc day day_of_week dense_rank element_at every filter first_value flatten floor format_datetime from_iso8601_date from_iso8601_timestamp from_unixtime geometric_mean greatest hour is_json_scalar json_extract json_extract_scalar json_format json_parse lag last_value lead least length lower lpad map_agg map_keys max max_by md5 min min_by minute mod month now ntile parse_datetime percent_rank position power quarter rank reduce regexp_extract regexp_like regexp_replace reverse round row_number rpad sequence sha256 split split_part sqrt starts_with stddev strpos substring sum to_hex to_iso8601 to_unixtime transform typeof upper url_extract_host uuid variance week year zip',
  doubleQuotedStrings: false, identifierQuotes: '"', slashComments: false, caseInsensitiveIdentifiers: true,
})

const Cassandra = SQLDialect.define({
  keywords: 'add aggregate all allow alter and any apply as asc ascii authorize batch begin by called clustering columnfamily compact contains consistency counter create cast custom default delete desc describe distinct drop each_quorum entries execute exists filtering finalfunc from frozen full function functions grant group if in index inet infinity initcond input insert into is json key keys keyspace keyspaces language like limit list local_one local_quorum login materialized modify nan nologin norecursive nosuperuser not null of on one options or order partition password per permission permissions primary quorum rename replace returns revoke role roles schema select set sfunc static storage stype superuser table three to token truncate ttl two type unlogged unset update use user users using values view where with writetime ann false true',
  types: 'ascii bigint blob boolean counter date decimal double duration float frozen inet int list map set smallint text time timestamp timeuuid tinyint tuple uuid varchar varint vector',
  doubleDollarQuotedStrings: true, doubleQuotedStrings: false, identifierQuotes: '"', slashComments: true, caseInsensitiveIdentifiers: true,
})

const InfluxQL = SQLDialect.define({
  keywords: 'all and as asc by create database databases delete desc drop duration explain field fill from group in insert into key keys kill limit measurement measurements none null offset or order policies previous query queries retention select series show slimit soffset tag time tz user users values where with join on inner left case when then else end over partition having union interval cast between like is not distinct',
  types: 'true false', builtin: 'count distinct integral mean median mode spread stddev sum bottom first last max min percentile sample top abs ceil floor round sqrt pow log cumulative_sum derivative difference elapsed moving_average non_negative_derivative non_negative_difference now holt_winters linear date_bin date_trunc avg selector_last selector_first',
  doubleQuotedStrings: false, identifierQuotes: '"', caseInsensitiveIdentifiers: false, backslashEscapes: true,
})

const Kafka = SQLDialect.define({
  keywords: 'all alter and asc between brokers by config create delete desc drop earliest from group groups in insert into is latest like limit move not null offset or order partition partitions replication reset select set show to topic topics values where with',
  types: 'true false', builtin: 'count', doubleQuotedStrings: false, identifierQuotes: '"', caseInsensitiveIdentifiers: false,
})
const CosmosDB = SQLDialect.define({
  keywords: 'and array as asc between by container create database delete desc distinct drop escape exists from group in insert into is join like limit not null offset on or order partition key remove select set throughput top update upsert value where',
  types: 'undefined',
  builtin: 'abs array_concat array_contains array_length array_slice avg concat contains count datetimeadd datetimediff endswith getcurrentdatetime getcurrenttimestamp index_of is_array is_bool is_defined is_null is_number is_object is_string left length lower ltrim max min regexmatch replace right round rtrim st_distance st_within startswith substring sum tostring trim upper vectordistance',
  doubleQuotedStrings: true, backslashEscapes: true, operatorChars: '*+-%<>!=&|^~/?:', identifierQuotes: '`',
})

const DynamoDB = SQLDialect.define({
  keywords: 'all and as asc begin between by commit delete desc exists from in insert into is missing modified new not old or order remove returning rollback select set update value where',
  types: 'true false null', builtin: 'attribute_type begins_with contains size BatchGetItem BatchWriteItem CreateTable DeleteItem DeleteTable DescribeTable GetItem ListTables PutItem Query Scan TransactWriteItems UpdateItem UpdateTable',
  doubleQuotedStrings: false, identifierQuotes: '"', caseInsensitiveIdentifiers: true,
})

/** The words of PL/SQL next to those of queries. Without them, a block would be hard to read. */
const Oracle = SQLDialect.define({
  keywords: `${PLSQL.spec.keywords ?? ''} fetch offset only first next rows identity generated always json json_value json_query json_table returning purge dual sysdate systimestamp rownum rowid listagg within over partition nvl nvl2 decode`,
  types: PLSQL.spec.types ?? '', builtin: PLSQL.spec.builtin ?? '', doubleDollarQuotedStrings: false, doubleQuotedStrings: false, identifierQuotes: '"', operatorChars: '*+-%<>!=~:', caseInsensitiveIdentifiers: true, plsqlQuotingMechanism: true, unquotedBitLiterals: false,
})

const Hana = SQLDialect.define({
  keywords: `${StandardSQL.spec.keywords ?? ''} column comment cube declare do dummy elseif explain foreach hierarchy history identity ifnull index intersect limit loop minus nclob nulls offset over partition plan referencing rename replace returns row sqlscript string_agg synonym table temporary top trigger truncate upsert while within`,
  types: 'alphanum bigint binary blob boolean char clob date decimal double float integer nchar nclob nvarchar real real_vector seconddate shorttext smalldecimal smallint st_geometry st_point text time timestamp tinyint varbinary varchar',
  builtin: 'add_days add_months add_seconds ascii bintohex ceil coalesce concat current_date current_schema current_timestamp current_user days_between floor greatest hextobin instr json_query json_table json_value lag lead least length locate lower lpad ltrim map median mod month monthname nullif rank replace_regexpr right round row_number rpad rtrim seconds_between session_context substr_regexpr substring sysuuid to_date to_decimal to_integer to_nvarchar to_timestamp to_varchar trim upper weekday year',
  doubleQuotedStrings: false, identifierQuotes: '"', operatorChars: '*+-%<>!=~&|/^:', caseInsensitiveIdentifiers: true,
})

const Db2 = SQLDialect.define({
  keywords: `${StandardSQL.spec.keywords ?? ''} atomic before comment current declare dynamic each elseif explain final generated handler identity if index iterate language leave limit listagg loop merge minus new nulls offset old over partition plan referencing rename reorg repeat replace returns row schema signal sql table temporary trigger truncate undo until view while with without`,
  types: 'bigint binary blob boolean char character clob date dbclob decfloat decimal double float graphic integer numeric real smallint time timestamp varbinary varchar vargraphic xml',
  builtin: 'abs add_days add_months ceil coalesce concat current_date current_timestamp dayname days days_between decode digits floor greatest hex json_query json_table json_value lag lead least length locate lower lpad ltrim mod month monthname nullif nvl posstr rank regexp_like regexp_replace regexp_substr replace right round row_number rpad rtrim strip substr sysdummy1 timestampdiff to_char to_date translate trim trunc upper value varchar_format week xmlserialize xmltable year',
  doubleQuotedStrings: false, identifierQuotes: '"', operatorChars: '*+-%<>!=~&|/^:', caseInsensitiveIdentifiers: true,
})

const Databricks = SQLDialect.define({
  keywords: `${StandardSQL.spec.keywords ?? ''} analyze anti catalog cluster clone comment copy cube delta describe distribute explain explode format history ignore ilike lateral limit location materialized merge minus nulls offset optimize options over overwrite partition partitioned pivot properties qualify refresh rename replace restore returns rollup schema semi show sort streaming tables tblproperties timestamp truncate unpivot use using vacuum version view volume window zorder`,
  types: 'array bigint binary boolean date decimal double float int interval long map object short smallint string struct timestamp timestamp_ltz timestamp_ntz tinyint variant void',
  builtin: 'array_agg coalesce collect_list collect_set concat_ws current_date current_timestamp date_add date_diff date_format date_trunc explode from_json get_json_object if ifnull listagg median nvl parse_json percentile regexp_extract row_number sequence split to_date to_json to_timestamp transform try_cast uuid',
  doubleQuotedStrings: true, identifierQuotes: '`', operatorChars: '*+-%<>!=~&|/^:', backslashEscapes: true, doubleDollarQuotedStrings: true, caseInsensitiveIdentifiers: true,
})

const Redshift = SQLDialect.define({
  keywords: `${StandardSQL.spec.keywords ?? ''} analyze approximate autorefresh backup copy credentials dateadd datediff datashare delimiter distkey diststyle encode even explain external format iam_role identity ignore ilike key late binding limit listagg materialized maxerror nulls parquet partitioned pivot qualify refresh region respect rename returns show similar sortkey stored super_only top truncate unload unpivot vacuum view`,
  types: 'bigint bool boolean char character date decimal double float float4 float8 geography geometry hllsketch int int2 int4 int8 integer interval numeric precision real smallint super text time timestamp timestamptz timetz varbyte varchar varying',
  builtin: 'json_parse json_serialize json_extract_path_text nvl nvl2 decode getdate sysdate date_trunc date_part to_char to_date median percentile_cont ratio_to_report strtok split_part regexp_substr regexp_replace convert_timezone',
  doubleQuotedStrings: false, identifierQuotes: '"', operatorChars: '*+-%<>!=~&|/^:', backslashEscapes: true, doubleDollarQuotedStrings: true, caseInsensitiveIdentifiers: true,
})

export const DIALECTS: Record<Exclude<Engine, 'mongodb' | 'redis' | 'elastic' | 'couch' | 'qdrant' | 'neo4j' | 'firestore'>, SQLDialect> = { mysql: MySQL, postgres: PostgreSQL, sqlite: SQLite, mssql: MSSQL, clickhouse: ClickHouse, duckdb: DuckDB, cassandra: Cassandra, dynamo: DynamoDB, cosmos: CosmosDB, oracle: Oracle, bigquery: BigQuery, spanner: Spanner, redshift: Redshift, databricks: Databricks, hana: Hana, db2: Db2, snowflake: Snowflake, trino: Trino, influx: InfluxQL, kafka: Kafka }

// The dialects know every reserved word of the server, and hundreds of those are never written by hand. They keep their colour, but only these are suggested.
const COMMON = new Set(`add after all alter analyze and any array as asc autoincrement auto_increment begin between bigint binary blob boolean bool by cascade case cast char check coalesce collate column comment commit concat conflict constraint
count create cross current_date current_timestamp cursor database date datetime decimal declare default delete delimiter desc describe distinct do double drop each else end engine enum except execute exists explain extract false fetch first float following for foreign from full function
grant group having identity if ignore ilike in index inner insert instead int integer intersect interval into is join json jsonb key last lateral left like limit materialized merge natural next no not nothing null nullif numeric nvarchar offset on only or order outer output over
partition pivot pragma preceding primary procedure qualify range real recursive references regexp replace restrict returning returns revoke right rollback row rows savepoint schema select sequence set show smallint sum avg min max table temporary text then time timestamp timestamptz tinyint to top trigger
true truncate unbounded union unique unsigned update use using uuid values varchar view when where window with within`.split(/\s+/))

/** What the editor suggests names from. */
export interface Known {
  catalog: Catalog
  /** Foreign keys, to suggest joins. */
  keys: DiagramKey[]
  /** Reads the tables of another schema, once its name is written. */
  load: (schema: string) => Promise<KnownTable[]>
}
export const NOTHING_KNOWN: Known = { catalog: { main: '', schemas: [], tables: [], routines: [] }, keys: [], load: () => Promise.resolve([]) }

export function sqlLanguage(engine: keyof typeof DIALECTS, { catalog, keys, load }: Known): LanguageSupport {
  const dialect = DIALECTS[engine]
  const every = keywordCompletionSource(dialect, true)
  const common: CompletionSource = async (context) => {
    const found = await every(context)
    return found && engine !== 'clickhouse' && engine !== 'bigquery' && engine !== 'spanner' && engine !== 'redshift' && engine !== 'databricks' && engine !== 'hana' && engine !== 'db2' && engine !== 'snowflake' && engine !== 'trino' && engine !== 'duckdb' && engine !== 'cassandra' && engine !== 'dynamo' && engine !== 'cosmos' && engine !== 'influx' && engine !== 'kafka' ? { ...found, options: found.options.filter((o) => COMMON.has(o.label.toLowerCase())) } : found
  }
  // A statement is rarely longer than this, and reading all of a large script on every key would be slow.
  const near = (context: CompletionContext): { text: string; start: number } => {
    const start = Math.max(0, context.pos - 20_000)
    return { text: context.state.sliceDoc(start, context.pos + 20_000), start }
  }
  const joins: CompletionSource = (context) => {
    const { text, start } = near(context)
    const before = text.slice(0, context.pos - start)
    if (!keys.length || !/\b(?:join|on)\s+\w*$/i.test(before)) return null
    const hints = joinHints(before, engine, keys)
    if (!hints.length) return null
    return { from: start + hints[0]!.from, options: hints.map((h, i) => ({ label: h.text, type: 'join', boost: 99 - i })) }
  }
  const extra = new Map<string, KnownTable[]>()
  const entities: CompletionSource = async (context) => {
    const { text, start } = near(context)
    const at = context.pos - start
    const all = (): Catalog => (extra.size ? { ...catalog, tables: [...catalog.tables, ...[...extra.values()].flat()] } : catalog)
    // A schema without tables, or one that cannot be read, is not asked for again.
    const missing = missingSchemas(text, at, engine, all()).filter((s) => !extra.has(s)).slice(0, 3)
    await Promise.all(missing.map(async (s) => { extra.set(s, await load(s).catch(() => [])) }))
    if (context.aborted) return null
    const found = entityHints(text, at, engine, all(), context.explicit)
    return found && { from: start + found.from, validFor: /^[\w$]*$/, options: found.hints.map((h) => ({ label: h.label, type: h.kind, boost: h.boost, ...(h.apply === undefined ? {} : { apply: h.apply }), ...(h.detail ? { detail: h.detail } : {}) })) }
  }
  return new LanguageSupport(dialect.language, [entities, joins, common].map((autocomplete) => dialect.language.data.of({ autocomplete })))
}
