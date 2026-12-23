/**
 * What an AI tool actually starts: `Storelight --mcp`. It only passes bytes between that
 * tool and the running app, which holds the connections and decides what is allowed.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'

/** Windows shares one list of pipes between all its users, so the name comes from the whole folder. */
export const socketPath = (folder: string): string =>
  process.platform === 'win32' ? `\\\\.\\pipe\\db-client-${createHash('sha256').update(folder.toLowerCase()).digest('hex').slice(0, 40)}` : join(folder, 'mcp.sock')

export function runBridge(folder: string): void {
  // This process must not touch the browser profile that the real app is using.
  const scratch = mkdtempSync(join(tmpdir(), 'db-client-mcp-'))
  app.setPath('sessionData', scratch)
  app.disableHardwareAcceleration()
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')

  let finished = false
  const finish = (code: number, message?: string): void => {
    if (finished) return
    finished = true
    if (message) process.stderr.write(`${message}\n`)
    try {
      rmSync(scratch, { recursive: true, force: true })
    } catch {
      // The system clears its temporary folder.
    }
    app.exit(code)
  }
  const socket = net.connect(socketPath(folder))
  socket.on('error', () => finish(1, 'Storelight is not reachable. Open the app and turn on AI access.'))
  socket.on('close', () => finish(0))
  process.stdout.on('error', () => finish(0))
  process.stdin.on('end', () => socket.end())
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
}
