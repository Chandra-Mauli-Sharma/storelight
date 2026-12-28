import type { RequestName, Requests } from '../../shared/api'
import type { DbErrorInfo } from '../../shared/types'

export class RequestError extends Error {
  constructor(readonly info: DbErrorInfo) {
    super(info.message)
  }
}

type Api = { [K in RequestName]: (...args: Parameters<Requests[K]>) => Promise<ReturnType<Requests[K]>> }

/** `api.connect(id)` sends a request to the main process and throws a RequestError on failure. */
export const api = new Proxy({} as Api, {
  get: (_target, name: string) => async (...args: unknown[]) => {
    const outcome = await window.bridge.request(name as RequestName, args)
    if (!outcome.ok) throw new RequestError(outcome.error)
    return outcome.value
  },
})

export function errorInfo(error: unknown): DbErrorInfo {
  if (error instanceof RequestError) return error.info
  return { message: error instanceof Error ? error.message : String(error) }
}

/** Where saved passwords are kept, as the person knows it. */
export const SAVED_IN = { label: window.bridge.onTeam ? 'on the server, encrypted' : window.bridge.platform === 'win32' ? 'on this computer, encrypted' : 'in the keychain' }.label
