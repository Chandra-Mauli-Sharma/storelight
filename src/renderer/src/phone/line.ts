import { lock, newKey, unlock, type PhoneCall, type PhoneCalls } from '../../../shared/phone'

interface Me { id: string; key: string }
const PLACE = 'storelight-phone'
/** The computer does not know this phone, or not any more. */
export class NotPaired extends Error {}
/** The computer does not answer. */
export class Away extends Error {}

const kept = (): Me | null => { try { return JSON.parse(localStorage.getItem(PLACE) ?? 'null') as Me | null } catch { return null } }
let me = kept()
let session: Promise<string> | null = null
let count = 0

async function send(who: Me, message: object): Promise<Record<string, unknown>> {
  let response: Response
  try { response = await fetch('/call', { method: 'POST', headers: { 'x-phone': who.id, 'content-type': 'application/octet-stream' }, body: lock(message, who.key) as BodyInit, signal: AbortSignal.timeout(90_000) }) } catch { throw new Away('The computer does not answer.') }
  if (response.status === 401) throw new NotPaired('This phone is not paired.')
  if (!response.ok) throw new Away('The computer does not answer.')
  const reply = unlock(new Uint8Array(await response.arrayBuffer()), who.key) as Record<string, unknown> | null
  if (!reply) throw new Away('The answer was changed on the way.')
  return reply
}
async function greet(who: Me): Promise<string> {
  const hello = newKey(12)
  const reply = await send(who, { hello, name: /iPhone/.test(navigator.userAgent) ? 'iPhone' : /iPad/.test(navigator.userAgent) ? 'iPad' : /Android/.test(navigator.userAgent) ? 'Android phone' : 'Browser' })
  if (reply['hello'] !== hello) throw new Away('The answer was changed on the way.')
  const given = reply['phone'] as Me | undefined
  if (given) { me = given; localStorage.setItem(PLACE, JSON.stringify(given)) }
  count = 0
  return String(reply['session'])
}

/** Uses the code in the address, once. It leaves the address, so that it is not kept in the history. */
export async function begin(): Promise<void> {
  const code = /^#(new-[\w-]+)\.([\w-]+)$/.exec(location.hash)
  if (code) {
    history.replaceState(null, '', location.pathname)
    session = greet({ id: code[1]!, key: code[2]! })
    try { await session } catch (error) { session = null; if (!me || !(error instanceof NotPaired)) throw error }
  }
  if (!me) throw new NotPaired('This phone is not paired.')
}

export async function call<K extends PhoneCall>(name: K, ...args: Parameters<PhoneCalls[K]>): Promise<ReturnType<PhoneCalls[K]>> {
  if (!me) throw new NotPaired('This phone is not paired.')
  for (let tries = 0; ; tries++) {
    const mine = (session ??= greet(me))
    let id: string
    try { id = await mine } catch (error) { session = null; throw error }
    const at = ++count
    const reply = await send(me, { session: id, at, call: name, args })
    if (reply['to'] !== at) throw new Away('The answer was changed on the way.')
    // The app was started again, so it does not know what was said before.
    if (reply['again'] && tries < 2) { if (session === mine) session = null; continue }
    const error = reply['error'] as { message: string } | undefined
    if (error) throw new Error(error.message)
    return reply['value'] as ReturnType<PhoneCalls[K]>
  }
}
