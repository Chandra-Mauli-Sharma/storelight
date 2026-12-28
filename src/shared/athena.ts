import { tokenize } from './sql'
import type { ConnectionProfile } from './types'

/** Amazon Athena, which runs the SQL of Trino on files in S3. It is a connection to Trino with these settings, and is asked through AWS. */
export interface AthenaOptions {
  region: string
  /** A profile of the AWS command line tool, used when there is no access key. */
  profile?: string
  workgroup?: string
  /** Where results are put, such as s3://bucket/results/. A workgroup can have a place of its own. */
  output?: string
  schema?: string
}

const REGION = /^[a-z]{2,3}(?:-[a-z]+)+-\d+$/
export const athenaHost = (region: string): string => `athena.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`
/** Whether this is an address of AWS itself, or none yet. */
export const isAthena = (host: string): boolean => !host.trim() || /^athena(?:-fips)?\.[a-z\d-]+\.(?:amazonaws\.com(?:\.cn)?|api\.aws)$/i.test(host.trim())
/** The settings of Athena, or null when it is another Trino. */
export function athenaOf({ engine, options }: Pick<ConnectionProfile, 'engine' | 'options'>): AthenaOptions | null {
  const all = new URLSearchParams(engine === 'trino' ? options ?? '' : '')
  const region = all.get('athena')
  if (region === null) return null
  const one = (name: string): string => all.get(name)?.trim() ?? ''
  return { region: region.trim().toLowerCase(), profile: one('profile'), workgroup: one('workgroup'), output: one('output'), schema: one('schema') }
}
/** Without a check, so that what is half typed can stay in the form. */
export const writeAthena = ({ region, ...rest }: AthenaOptions): string => new URLSearchParams({ athena: region, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v)) }).toString()
/** Throws words for the person when a setting is not right. */
export function checkAthena(options: AthenaOptions): AthenaOptions {
  const { region, profile, workgroup, output } = options
  if (!REGION.test(region)) throw new Error('Enter the region of Athena, such as ap-south-1.')
  // It ends up in the arguments of a program.
  if (profile && !/^[^-\s\p{Cc}][^\p{Cc}]{0,100}$/u.test(profile)) throw new Error(`"${profile}" is not the name of an AWS profile.`)
  if (workgroup && !/^[a-z\d._-]{1,128}$/i.test(workgroup)) throw new Error(`"${workgroup}" is not the name of a workgroup.`)
  if (output && !/^s3:\/\/[a-z\d][a-z\d.-]+(?:\/.*)?$/.test(output)) throw new Error('The place for results looks like s3://my-bucket/results/.')
  return options
}

const SIMPLE: Record<string, string> = { string: 'varchar', int: 'integer', float: 'real', binary: 'varbinary', numeric: 'decimal' }
/** The types of tables are those of Hive, and queries use those of Trino. */
export function athenaType(hive: string): string {
  const text = hive.trim()
  let at = 0
  const read = (): string => {
    const word = /^\s*[^<>,:()]+/.exec(text.slice(at))?.[0] ?? ''
    at += word.length
    const name = word.trim().toLowerCase()
    const next = text[at]
    if (next === '(') { const end = text.indexOf(')', at); if (end < 0) { at = text.length; return name } const size = text.slice(at, end + 1); at = end + 1; return `${SIMPLE[name] ?? name}${size.replace(/\s/g, '')}` }
    if (next !== '<') { if (!word) at++; return SIMPLE[name] ?? name }
    at++
    const parts: string[] = []
    while (at < text.length && text[at] !== '>') {
      if (name === 'struct') {
        const field = /^\s*([^:]+):/.exec(text.slice(at))
        if (!field) { at = text.length; break }
        at += field[0].length
        parts.push(`${/^\w+$/.test(field[1]!.trim()) ? field[1]!.trim() : `"${field[1]!.trim()}"`} ${read()}`)
      } else parts.push(read())
      if (text[at] === ',') at++
    }
    at++
    return `${name === 'struct' ? 'row' : name}(${parts.join(', ')})`
  }
  return read()
}

/** Statements about tables go to another part of Athena, which takes names in backticks only. In others that a person writes, double quotes can also hold texts. */
export function athenaSql(sql: string): string {
  const plain = sql.replace(/;\s*$/, '')
  if (!/^\s*(?:drop\s+(?:table|database|schema)|show\s+(?:create\s+table|partitions|tblproperties|columns)|describe|msck)\b/i.test(plain)) return plain
  let out = ''
  let at = 0
  for (const t of tokenize(plain, 'trino')) if (t.kind === 'ident' && t.text.startsWith('"')) { out += `${plain.slice(at, t.start)}\`${t.text.slice(1, -1).replaceAll('""', '"')}\``; at = t.end }
  return out + plain.slice(at)
}

/** A table is a folder in S3, so it is written out for the person to fill in where that is. */
export const newAthenaTable = (schema: string, files = false): string => files
  ? `-- The files stay where they are, and each query reads them. All of them in the folder belong to the table.
-- For files with commas, put this in place of STORED AS PARQUET:
--   ROW FORMAT SERDE 'org.apache.hadoop.hive.serde2.OpenCSVSerde'
-- and, when the first line has the names, this at the end: TBLPROPERTIES ('skip.header.line.count' = '1')
CREATE EXTERNAL TABLE \`${schema}\`.\`new_table\` (
  id bigint,
  name string,
  created timestamp
)
STORED AS PARQUET
LOCATION 's3://my-bucket/new_table/';`
  : `-- An Iceberg table can also be changed row by row. Its files are kept in the folder that you give it.
CREATE TABLE \`${schema}\`.\`new_table\` (
  id bigint,
  name string,
  created timestamp
)
PARTITIONED BY (day(created))
LOCATION 's3://my-bucket/new_table/'
TBLPROPERTIES ('table_type' = 'ICEBERG');`
