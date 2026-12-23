import { app, net } from 'electron'
import { isNewer } from '../shared/version'

const LATEST = 'https://registry.npmjs.org/storelight/latest'

/** The newest version on npm when it is newer than this one. Nothing about this computer or its databases is sent. */
export async function newerVersion(): Promise<string | null> {
  try {
    const answer = await net.fetch(LATEST, { signal: AbortSignal.timeout(10_000), credentials: 'omit', headers: { accept: 'application/json' } })
    if (!answer.ok) return null
    const { version } = (await answer.json()) as { version?: unknown }
    return typeof version === 'string' && isNewer(version, app.getVersion()) ? version : null
  } catch {
    // Without a connection there is nothing to say.
    return null
  }
}
