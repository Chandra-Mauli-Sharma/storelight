// Writes the text of a release on GitHub: what CHANGELOG.md says about the version, and which file to take.
//   node npm/notes.mjs 1.58.0
import { readFileSync } from 'node:fs'

const [major, minor] = process.argv[2].split('.')
const part = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').split(/^## /m).find((p) => p.startsWith(`${major}.${minor} `))
if (!part) throw new Error(`CHANGELOG.md says nothing about ${major}.${minor}`)

console.log(`${part.slice(part.indexOf('\n')).trim()}

## Which file

| System | File |
|---|---|
| macOS with Apple silicon | \`Storelight-mac-arm64.dmg\` |
| macOS with Intel | \`Storelight-mac-x64.dmg\` |
| Windows | \`Storelight-win-x64.exe\`, or \`arm64\` for ARM |
| Debian and Ubuntu | \`Storelight-linux-amd64.deb\`, or \`arm64\` for ARM |
| Other Linux | \`Storelight-linux-x86_64.AppImage\`, or \`arm64\` for ARM |

With Node.js, \`npx storelight@latest\` installs the same app. The files are not signed by Apple or Microsoft yet, so your system asks before it opens one. [How to open it](https://chandra-mauli-sharma.github.io/storelight/download/)`)
