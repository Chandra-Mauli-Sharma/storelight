/**
 * Encrypts what is saved, with a key from the system keychain.
 *
 * Electron asks for the key once. When the person closes the prompt of the keychain, it remembers that until the app
 * ends, and never asks again. A second process of the same app has not asked yet, so it can. It then holds the key,
 * and answers for as long as the app runs.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { app, safeStorage } from 'electron'
import { DbError } from '../core/errors'

type Work = { encrypt: string } | { decrypt: string }
type Reply = { done: string } | { refused: true } | { failed: true }

// Lets a test close the prompt: the key is refused while this file exists.
const refusal = app.isPackaged ? undefined : process.env['DB_CLIENT_REFUSE_KEYCHAIN']

async function here(work: Work): Promise<Reply> {
  if (refusal && existsSync(refusal)) return { refused: true }
  if ('encrypt' in work) {
    // Encrypting only fails without a key.
    try { return { done: (await safeStorage.encryptStringAsync(work.encrypt)).toString('base64') } } catch { return { refused: true } }
  }
  try {
    return { done: (await safeStorage.decryptStringAsync(Buffer.from(work.decrypt, 'base64'))).result }
  } catch (error) {
    // On Linux, a locked keyring looks the same as a wrong key.
    return process.platform === 'linux' || /temporarily unavailable/.test(String(error)) ? { refused: true } : { failed: true }
  }
}

/** The other process, once the person has let it have the key. */
class Asker {
  private readonly waiting: ((reply: Reply) => void)[] = []
  constructor(private readonly child: ChildProcess) {
    createInterface({ input: child.stdout! }).on('line', (line) => {
      if (!line.startsWith('{')) return
      this.waiting.shift()?.(JSON.parse(line) as Reply)
    })
    const end = (): void => { for (const w of this.waiting.splice(0)) w({ refused: true }) }
    child.on('error', end)
    child.on('exit', end)
    child.stdin!.on('error', () => {})
  }
  ask(work: Work): Promise<Reply> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return Promise.resolve({ refused: true })
    return new Promise((resolve) => { this.waiting.push(resolve); this.child.stdin!.write(`${JSON.stringify(work)}\n`) })
  }
  stop(): void { this.child.stdin!.end() }
}

let refused = false
let asker: Asker | null = null
/** One prompt at a time. Connections that are opened together wait for the same one. */
let asking: Promise<void> | null = null

async function run(work: Work, quiet: boolean): Promise<Reply> {
  await asking
  if (asker) {
    const reply = await asker.ask(work)
    if (!('refused' in reply)) return reply
    asker.stop()
    asker = null
  }
  // Windows has no prompt that could be closed.
  if (!refused || process.platform === 'win32') {
    const reply = await here(work)
    refused = 'refused' in reply
    return reply
  }
  if (quiet) return { refused: true }
  if (asking) return run(work, quiet)
  const made = new Asker(spawn(process.execPath, [...(app.isPackaged ? [] : [app.getAppPath()]), ...(process.argv.includes('--no-sandbox') ? ['--no-sandbox'] : []), '--vault'], { stdio: ['pipe', 'pipe', 'ignore'] }))
  const first = made.ask(work)
  asking = first.then((reply) => {
    if ('refused' in reply) made.stop()
    else asker = made
    asking = null
  })
  await asking
  return first
}

const REFUSED = 'Storelight was not allowed to use the keychain. Try again, and allow it when your computer asks.'
const answer = (reply: Reply, failed: string): string => {
  if ('done' in reply) return reply.done
  if ('refused' in reply) throw new DbError(REFUSED, { code: 'KEYCHAIN' })
  throw new DbError(failed)
}
export const encrypt = async (text: string): Promise<string> => answer(await run({ encrypt: text }, false), REFUSED)
/** With `quiet`, a person who said no is not asked again. That is for work in the background. */
export const decrypt = async (saved: string, failed: string, quiet = false): Promise<string> => answer(await run({ decrypt: saved }, quiet), failed)

export async function canEncrypt(): Promise<boolean> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return false
  // On Linux without a keyring Electron falls back to a fixed key, which protects nothing.
  return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'
}

/** `Storelight --vault`: answers the app until it ends. Nothing secret is in its arguments. */
export function runVault(): void {
  // This process must not touch the browser profile that the app is using.
  const scratch = mkdtempSync(join(tmpdir(), 'storelight-vault-'))
  const key = join(app.getPath('userData'), 'Local State')
  if (existsSync(key)) copyFileSync(key, join(scratch, 'Local State'))
  app.setPath('sessionData', scratch)
  app.disableHardwareAcceleration()
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  app.on('window-all-closed', () => {})
  const finish = (): void => {
    try { rmSync(scratch, { recursive: true, force: true }) } catch { /* The system clears its temporary folder. */ }
    app.exit(0)
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, finish)
  process.stdout.on('error', finish)
  void app.whenReady().then(async () => {
    for await (const line of createInterface({ input: process.stdin })) process.stdout.write(`${JSON.stringify(await here(JSON.parse(line) as Work))}\n`)
    finish()
  })
}
