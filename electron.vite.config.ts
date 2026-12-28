import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import { words } from './i18n/mark'

// The splash screen runs no scripts, so its version number is written in when the app is built.
process.env['VITE_APP_VERSION'] = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version

export default defineConfig({
  // The SQL Server driver can keep column keys in Azure Key Vault, which is not offered.
  main: { resolve: { alias: [{ find: /^@azure\/keyvault-.*/, replacement: resolve('src/core/noAzure.ts') }] }, build: { rollupOptions: { input: { index: 'src/main/index.ts', sqliteHost: 'src/core/sqliteHost.ts', duckdbHost: 'src/core/duckdbHost.ts' } } } },
  preload: { build: { rollupOptions: { input: 'src/preload/index.ts', output: { format: 'cjs', entryFileNames: 'index.cjs' } } } },
  renderer: {
    root: 'src/renderer',
    publicDir: resolve('src/renderer/public'),
    plugins: [words(), react()],
    build: { rollupOptions: { input: ['src/renderer/index.html', 'src/renderer/splash.html', 'src/renderer/phone.html'] }, chunkSizeWarningLimit: 2000 },
  },
})
