import { readFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

// The splash screen runs no scripts, so its version number is written in when the app is built.
process.env['VITE_APP_VERSION'] = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version

export default defineConfig({
  main: { build: { rollupOptions: { input: { index: 'src/main/index.ts', sqliteHost: 'src/core/sqliteHost.ts' } } } },
  preload: { build: { rollupOptions: { input: 'src/preload/index.ts', output: { format: 'cjs', entryFileNames: 'index.cjs' } } } },
  renderer: {
    root: 'src/renderer',
    plugins: [react()],
    build: { rollupOptions: { input: ['src/renderer/index.html', 'src/renderer/splash.html'] }, chunkSizeWarningLimit: 2000 },
  },
})
