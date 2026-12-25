#!/usr/bin/env node
// Asks npm, from GitHub Actions, for which of the Storelight packages it trusts this workflow. Publishes nothing.
// What npm answers is a short-lived key. It is neither shown nor kept.
const scope = process.env.APP_SCOPE || '@cmsdev'
const systems = ['darwin', 'linux', 'win32'].flatMap((s) => [`${s}-arm64`, `${s}-x64`])
const names = ['storelight', `${scope}/storelight`, ...systems.map((s) => `${scope}/storelight-${s}`)]

const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: key } = process.env
if (!url || !key) { console.log('::error::GitHub gives this job no identity. It needs the permission id-token: write.'); process.exit(1) }
if (!process.env.APP_SCOPE) console.log('::warning::The repository variable APP_SCOPE is not set. Without a token, publishing needs it.')

let missing = 0
for (const name of names) {
  const identity = await (await fetch(`${url}&audience=npm:registry.npmjs.org`, { headers: { Authorization: `Bearer ${key}` } })).json()
  const answer = await fetch(`https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/${name.replace('/', '%2f')}`, { method: 'POST', headers: { Authorization: `Bearer ${identity.value}` } })
  if (answer.ok) console.log(`::notice::${name}: npm trusts this workflow`)
  else { missing++; console.log(`::error::${name}: not trusted (${answer.status} ${String((await answer.json().catch(() => ({}))).message ?? '').slice(0, 200)})`) }
}
process.exitCode = missing ? 1 : 0
