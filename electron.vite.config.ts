import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

// The splash screen runs no scripts, so its version number is written in when the app is built.
process.env['VITE_APP_VERSION'] = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version

export default defineConfig({
  // The SQL Server driver loads 47 MB of code for Microsoft's cloud sign-in, which is not offered.
  main: { resolve: { alias: [{ find: /^@azure\/.*/, replacement: resolve('src/core/noAzure.ts') }] }, build: { rollupOptions: { input: { index: 'src/main/index.ts', sqliteHost: 'src/core/sqliteHost.ts', duckdbHost: 'src/core/duckdbHost.ts' } } } },
  preload: { build: { rollupOptions: { input: 'src/preload/index.ts', output: { format: 'cjs', entryFileNames: 'index.cjs' } } } },
  renderer: {
    root: 'src/renderer',
    publicDir: resolve('src/renderer/public'),
    plugins: [react()],
    build: { rollupOptions: { input: ['src/renderer/index.html', 'src/renderer/splash.html'] }, chunkSizeWarningLimit: 2000 },
  },
})
