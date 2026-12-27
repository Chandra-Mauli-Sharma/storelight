import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const root = resolve(import.meta.dirname, '../..')
const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string }

/** The page of the server of a team. `npm run build:server` */
export default defineConfig({
  root: import.meta.dirname, base: '/', plugins: [react()],
  define: { 'import.meta.env.VITE_APP_VERSION': JSON.stringify(version) },
  build: { outDir: resolve(root, 'out/team'), emptyOutDir: true, chunkSizeWarningLimit: 4000 },
})
