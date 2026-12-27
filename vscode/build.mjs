// Makes the one file that the editor loads: node vscode/build.mjs
import { copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'rolldown'

const here = import.meta.dirname
await build({ input: join(here, 'src/extension.ts'), platform: 'node', external: ['vscode'], logLevel: 'warn', output: { file: join(here, 'dist/extension.js'), format: 'cjs' } })
await copyFile(join(here, '../LICENSE'), join(here, 'LICENSE'))
