declare module 'hdb' {
  import type { EventEmitter } from 'node:events'
  import type { Duplex } from 'node:stream'
  export interface Column { columnName: string; columnDisplayName: string; dataType: number; fraction: number; length: number }
  export interface Large { read(done: (error: Error | null, bytes: Buffer) => void): void }
  export interface Cursor {
    metadata: Column[]
    closed: boolean
    setFetchSize(rows: number): void
    createArrayStream(): AsyncIterable<unknown[][]> & Duplex
    close(done: (error?: Error) => void): void
  }
  export interface Prepared {
    execute(values: object, options: { rowsAsArray: true }, done: (error: ServerFailure | null, given?: unknown, ...more: unknown[]) => void): void
    drop(done?: () => void): void
  }
  export interface ServerFailure extends Error { code?: number | string; position?: number }
  export interface Client extends EventEmitter {
    readonly readyState: string
    /** Not a part of what is documented. The version of the driver is fixed because of it. */
    _connection: { _connectFn: (options: object, done: (error: Error | null, socket?: Duplex) => void) => void; connectOptions: { connectionId?: number } }
    connect(done: (error?: ServerFailure) => void): void
    setAutoCommit(on: boolean): void
    execute(sql: string, options: { rowsAsArray: true }, done: (error: ServerFailure | null, first?: unknown, ...more: unknown[]) => void): void
    prepare(sql: string, done: (error: ServerFailure | null, statement: Prepared) => void): void
    end(): void
    destroy(): void
  }
  const hdb: { createClient(options: Record<string, unknown>): Client }
  export default hdb
}
