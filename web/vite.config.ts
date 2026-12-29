import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { words } from '../i18n/mark'

const root = resolve(import.meta.dirname, '..')
/** Other databases need a network connection of their own, which a browser does not give. */
const LEFT_OUT = /src\/core\/(?:backup|backupMssql|backupOracle|dynamo|duckdb|cassandra|elastic|bigquery|snowflake|trino|athena|influx|couch|qdrant|kafka|kafkaWire|neo4j|firestore|spanner|redshift|databricks|hana|db2|cosmos|entra|google|clickhouse|clickhouseWhole|mongo|mongoWhole|redis|mongoValues|mssql|mysql|pgTools|oracle|postgres|tunnel|proxy|aws|sqliteRemote)\.ts$/
const leaveOut: Plugin = {
  name: 'leave-out', enforce: 'pre',
  load(id) {
    if (!LEFT_OUT.test(id)) return null
    const names = [...readFileSync(id, 'utf8').matchAll(/^export (?:abstract )?(?:async )?(?:const|let|function\*?|class) (\w+)/gm)].map((m) => m[1])
    return `function none() { throw new Error('This needs the app.') }\n${names.map((n) => `export { none as ${n} }`).join('\n')}`
  },
}
const shims = resolve(import.meta.dirname, 'shims.ts')

/** The page where plugins run, the same one as in the app. */
const pluginPage: Plugin = { name: 'plugin-page', generateBundle() { this.emitFile({ type: 'asset', fileName: 'plugin.html', source: readFileSync(resolve(root, 'src/renderer/public/plugin.html')) }) } }

/** Storelight as a page to try it on, with SQLite in the browser. `npm run build:web` */
export default defineConfig({
  root: import.meta.dirname, base: './',
  plugins: [leaveOut, pluginPage, words(), react()],
  resolve: { alias: [{ find: /^node:.*/, replacement: shims }] },
  define: { 'import.meta.env.VITE_APP_VERSION': JSON.stringify((JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string }).version) },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  build: { outDir: resolve(root, 'out/web'), emptyOutDir: true, chunkSizeWarningLimit: 4000 },
})
