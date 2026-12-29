// Makes the npm packages from the apps in release/: one per system, and a small one that picks the right one.
// It does not publish anything. For an organization give a name: node npm/build.mjs @team/storelight
// With --built-here it packs only the systems that are in release/, for when each one is built on its own computer.
import { execFile } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { bundleCheck } from './bundle.mjs'

const run = promisify(execFile)
const root = join(import.meta.dirname, '..')
const release = join(root, 'release')
const out = join(release, 'npm')
const builtHere = process.argv.includes('--built-here')
const name = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'storelight'
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const SYSTEMS = {
  'darwin-arm64': 'mac-arm64', 'darwin-x64': 'mac', 'win32-x64': 'win-unpacked', 'win32-arm64': 'win-arm64-unpacked', 'linux-x64': 'linux-unpacked', 'linux-arm64': 'linux-arm64-unpacked',
}
// Taken out by hand when it is decided where the packages go.
const common = { version, private: true, type: 'module', engines: { node: '>=20.6' }, license: 'MIT', author: 'Chandra Mauli Sharma', homepage: 'https://chandra-mauli-sharma.github.io/storelight/' }
// What people type when they look for a tool like this. Only what it does.
const keywords = [
  'database', 'database-client', 'database-gui', 'database-management', 'db-client', 'sql', 'sql-client', 'sql-editor', 'gui', 'desktop', 'electron',
  'mysql', 'mysql-client', 'mariadb', 'postgresql', 'postgres', 'postgres-client', 'sql-server', 'mssql', 'oracle', 'oracle-client', 'plsql', 'sqlite', 'sqlite-browser', 'duckdb', 'clickhouse', 'bigquery', 'snowflake', 'trino', 'influxdb', 'couchdb', 'qdrant', 'kafka', 'neo4j', 'cypher', 'mongodb', 'mongodb-gui', 'cassandra', 'scylladb', 'dynamodb', 'dynamodb-gui', 'elasticsearch', 'opensearch', 'redis', 'redis-gui',
  'csv', 'excel', 'json', 'er-diagram', 'query-plan', 'ai', 'text-to-sql', 'claude', 'openai', 'ollama', 'mcp', 'mcp-server', 'model-context-protocol',
]

function begin(folder, details) {
  mkdirSync(folder, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'storelight.mjs'), join(folder, 'storelight.mjs'))
  chmodSync(join(folder, 'storelight.mjs'), 0o755)
  copyFileSync(join(root, 'LICENSE'), join(folder, 'LICENSE'))
  writeFileSync(join(folder, 'package.json'), `${JSON.stringify({ ...details, ...common }, null, 2)}\n`)
}

rmSync(out, { recursive: true, force: true })
const missing = Object.values(SYSTEMS).filter((folder) => !existsSync(join(release, folder)))
if (missing.length && !(builtHere && missing.length < Object.keys(SYSTEMS).length)) throw new Error(`These have not been built: ${missing.join(', ')}`)

begin(join(out, 'storelight'), {
  name, description: 'Universal database client and SQL editor for MySQL, PostgreSQL, SQL Server, Oracle, SQLite, DuckDB, MariaDB, ClickHouse, BigQuery, Snowflake, Trino, InfluxDB, Kafka, MongoDB, CouchDB, Qdrant, Neo4j, Cassandra, DynamoDB, Elasticsearch and Redis. Desktop GUI with AI help and an MCP server, for macOS, Windows and Linux.', keywords,
  // The MCP Registry takes a package for the server with this name.
  mcpName: 'io.github.Chandra-Mauli-Sharma/storelight',
  bin: { storelight: 'storelight.mjs' }, files: ['storelight.mjs', 'check.mjs'], optionalDependencies: Object.fromEntries(Object.keys(SYSTEMS).map((s) => [`${name}-${s}`, version])),
})
// The check of migration files runs without the app, so it travels in the small package.
await bundleCheck(join(out, 'storelight'))
writeFileSync(join(out, 'storelight', 'README.md'), readFileSync(join(import.meta.dirname, 'README.md'), 'utf8').replaceAll('npx storelight@', `npx ${name}@`))

for (const [system, folder] of Object.entries(SYSTEMS)) {
  if (missing.includes(folder)) continue
  const [os, cpu] = system.split('-')
  const to = join(out, `storelight-${system}`)
  // Each also works alone, which is how it can be tried before it is published.
  begin(to, { name: `${name}-${system}`, description: `The Storelight database client for ${system}. Install it with: npx ${name}@latest`, bin: { [`storelight-${system}`]: 'storelight.mjs' }, files: ['storelight.mjs', 'app', 'app.tar.xz'], os: [os], cpu: [cpu] })
  writeFileSync(join(to, 'README.md'), `# Storelight for ${system}\n\nThis is the app itself for one system. Install [Storelight](https://chandra-mauli-sharma.github.io/storelight/), a database client for MySQL, PostgreSQL, SQL Server, Oracle, SQLite, DuckDB, MariaDB, ClickHouse, BigQuery, Snowflake, Trino, InfluxDB, Kafka, MongoDB, CouchDB, Qdrant, Neo4j, Cassandra, DynamoDB, Elasticsearch and Redis, with:\n\n\`\`\`sh\nnpx ${name}@latest\n\`\`\`\n`)
  // npm drops the links that a Mac app has inside, so that one travels as an archive.
  if (os === 'darwin') await run('tar', ['-C', join(release, folder), '-cJf', join(to, 'app.tar.xz'), 'Storelight.app'], { env: { ...process.env, XZ_OPT: '-T0 -3' } })
  else {
    cpSync(join(release, folder), join(to, 'app'), { recursive: true })
    writeFileSync(join(to, 'app', 'storelight.json'), JSON.stringify({ id: 'com.dbclient.desktop', version }))
  }
}
