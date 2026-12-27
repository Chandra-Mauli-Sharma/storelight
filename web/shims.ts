/** What the shared code expects of Node.js, as far as SQLite needs it. Everything stays in this page. */
class Bytes {
  static byteLength(text: string): number { return new TextEncoder().encode(text).length }
}
Object.assign(globalThis, { Buffer: Bytes, process: { platform: 'browser', env: {} } })
// Node gives an object for a timer, and a browser gives a number.
Object.assign(Number.prototype, { unref() { return this }, ref() { return this } })

export const homedir = (): string => '/'
export const join = (...parts: string[]): string => parts.join('/')
export const constants = { W_OK: 2 }
/** The only file is the one that the sample is in. */
export const access = async (): Promise<void> => {}
export const createServer = (): never => { throw new Error('Not in a browser.') }
export const createHash = createServer
export const spawn = createServer
export default { createServer, connect: createServer }
