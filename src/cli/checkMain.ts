import { runCheck } from './check'

process.exitCode = runCheck(process.argv.slice(2))
