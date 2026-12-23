import { createReadStream } from 'node:fs'
import type { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { DbError } from '../core/errors'

export function openBackup(path: string): Readable {
  const file = createReadStream(path, { highWaterMark: 1024 * 1024 })
  if (!path.toLowerCase().endsWith('.gz')) return file
  const unpacked = createGunzip()
  file.on('error', (error) => unpacked.destroy(error))
  return file.pipe(unpacked)
}

/** The text of a backup, piece by piece. Bytes that are not text would be damaged, so they are refused. */
export async function* backupText(path: string): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const decode = (bytes?: Buffer): string => {
    try {
      return bytes ? decoder.decode(bytes, { stream: true }) : decoder.decode()
    } catch {
      throw new DbError('This file holds raw binary data, which would be damaged. Make it again with mysqldump --hex-blob, or with Back up in Storelight.')
    }
  }
  for await (const bytes of openBackup(path)) yield decode(bytes as Buffer)
  yield decode()
}
