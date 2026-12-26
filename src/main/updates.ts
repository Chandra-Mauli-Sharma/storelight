import { app, net } from 'electron'
import type { AboutPage } from '../shared/api'
import { isNewer } from '../shared/version'

const REPOSITORY = 'https://github.com/Chandra-Mauli-Sharma/storelight'
const PAGES: Record<AboutPage, string> = {
  guide: 'https://chandra-mauli-sharma.github.io/storelight/guide/',
  downloads: 'https://chandra-mauli-sharma.github.io/storelight/download/',
  news: 'https://chandra-mauli-sharma.github.io/storelight/news/',
  problem: `${REPOSITORY}/issues/new/choose`,
}
/** Only these pages can be asked for, and never an address of the caller's own. */
export function pageUrl(page: AboutPage): string {
  if (!Object.hasOwn(PAGES, page)) throw new Error('There is no such page')
  return PAGES[page]
}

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
