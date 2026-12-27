import { resolve } from 'node:path'
import { defineConfig } from 'vite'

/** The server of a team, which runs on Node.js without Electron. `npm run build:server` */
export default defineConfig({
  resolve: { alias: [{ find: /^@azure\/keyvault-.*/, replacement: resolve('src/core/noAzure.ts') }] },
  // Everything is inside, so that it runs without a folder of packages. Compiled parts are left out: SSH does without them.
  ssr: { noExternal: true },
  build: { ssr: true, target: 'node22', outDir: 'out/server', emptyOutDir: true, rollupOptions: { external: /\.node$/, input: { start: 'src/server/start.ts' }, output: { entryFileNames: '[name].mjs', chunkFileNames: '[name]-[hash].mjs' } } },
})
