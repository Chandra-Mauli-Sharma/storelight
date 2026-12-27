import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DbError } from '../core/errors'

/** Encrypts what the server keeps, such as the passwords of databases. */
export class Vault {
  private readonly key: Buffer

  /** With no key of your own, one is made beside the data. Then a copy of the whole folder holds both. */
  constructor(folder: string, own = '') {
    mkdirSync(folder, { recursive: true })
    const path = join(folder, 'key')
    if (own) {
      if (own.length < 24) throw new Error('STORELIGHT_KEY has to be at least 24 characters long.')
      this.key = createHash('sha256').update(own).digest()
    } else {
      if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' })
      this.key = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64')
      if (this.key.length !== 32) throw new Error(`${path} does not hold a key.`)
    }
  }
  close(text: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
  }
  open(closed: string): string {
    const all = Buffer.from(closed, 'base64')
    try {
      const cipher = createDecipheriv('aes-256-gcm', this.key, all.subarray(0, 12))
      cipher.setAuthTag(all.subarray(12, 28))
      return Buffer.concat([cipher.update(all.subarray(28)), cipher.final()]).toString('utf8')
    } catch {
      throw new DbError('This was saved with another key. Start the server with the STORELIGHT_KEY or the key file that it had before.')
    }
  }
}

const COST: ScryptOptions = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const derive = (password: string, salt: Buffer): Promise<Buffer> => new Promise((resolve, reject) => scrypt(password.normalize('NFKC'), salt, 32, COST, (error, key) => (error ? reject(error) : resolve(key))))
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('base64')}.${(await derive(password, salt)).toString('base64')}`
}
export async function isPassword(password: string, kept: string): Promise<boolean> {
  const [salt = '', hash = ''] = kept.split('.')
  const wanted = Buffer.from(hash, 'base64')
  const given = await derive(password, Buffer.from(salt, 'base64'))
  return wanted.length === given.length && timingSafeEqual(wanted, given)
}
/** A secret for a link or a cookie. Only its digest is kept. */
export const newToken = (): string => randomBytes(32).toString('base64url')
export const digest = (token: string): string => createHash('sha256').update(token).digest('base64url')
