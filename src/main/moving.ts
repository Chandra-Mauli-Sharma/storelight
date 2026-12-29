/** Locks what goes to another computer with a password, and opens it again there. */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { DbError } from '../core/errors'
import { MOVE_PASSWORD } from '../shared/moving'

/** The first bytes say what the file is and how its key is made, so that this can change later. */
const MARK = Buffer.from('STORELIGHT MOVE 1\n', 'latin1')
const SALT = 16
const IV = 12
const TAG = 16
export const MOST_BYTES = 100_000_000
/** Takes about half a second and 128 MB, which makes guessing slow. */
const COST = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }

const keyOf = (password: string, salt: Buffer): Promise<Buffer> => new Promise((resolve, reject) => {
  // The same letters can be typed in more than one way on another keyboard.
  scrypt(password.normalize('NFKC'), salt, 32, COST, (error, key) => { if (error) reject(error); else resolve(key) })
})

export async function lock(content: unknown, password: string): Promise<Buffer> {
  if (typeof password !== 'string' || password.length < MOVE_PASSWORD) throw new DbError(`Use a password of at least ${MOVE_PASSWORD} characters.`)
  const salt = randomBytes(SALT)
  const iv = randomBytes(IV)
  const cipher = createCipheriv('aes-256-gcm', await keyOf(password, salt), iv).setAAD(MARK)
  const body = Buffer.concat([cipher.update(await promisify(gzip)(JSON.stringify(content))), cipher.final()])
  return Buffer.concat([MARK, salt, iv, cipher.getAuthTag(), body])
}

export function isMove(bytes: Buffer): boolean {
  return bytes.length > MARK.length + SALT + IV + TAG && bytes.subarray(0, MARK.length).equals(MARK)
}

export async function unlock(bytes: Buffer, password: string): Promise<unknown> {
  if (!isMove(bytes)) {
    throw new DbError(bytes.subarray(0, 16).toString('latin1') === 'STORELIGHT MOVE ' ? 'A newer version of Storelight made this file. Update this one first.' : 'This is not a file that Storelight made to move to another computer.')
  }
  let at = MARK.length
  const take = (n: number): Buffer => bytes.subarray(at, (at += n))
  const salt = take(SALT)
  const iv = take(IV)
  const tag = take(TAG)
  const cipher = createDecipheriv('aes-256-gcm', await keyOf(String(password), salt), iv, { authTagLength: TAG }).setAAD(MARK).setAuthTag(tag)
  let open: Buffer
  try { open = Buffer.concat([cipher.update(bytes.subarray(at)), cipher.final()]) } catch { throw new DbError('The password is wrong, or the file is damaged.') }
  return JSON.parse((await promisify(gunzip)(open, { maxOutputLength: MOST_BYTES * 5 })).toString('utf8')) as unknown
}
