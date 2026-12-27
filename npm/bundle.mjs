// Makes check.mjs, the part of `storelight check` that reads migration files. It needs neither the app nor a database.
// On its own it writes to the folder given: node npm/bundle.mjs out/check
import { join } from 'node:path'
import { build } from 'rolldown'

const root = join(import.meta.dirname, '..')
export const bundleCheck = (folder) => build({ input: join(root, 'src/cli/check.ts'), platform: 'node', logLevel: 'warn', output: { file: join(folder, 'check.mjs'), format: 'esm' } })

if (process.argv[1] === import.meta.filename) await bundleCheck(process.argv[2] ?? join(root, 'out/check'))
