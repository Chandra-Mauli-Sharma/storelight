import Anthropic from '@anthropic-ai/sdk'
import { app, net, safeStorage } from 'electron'
import { DbError } from '../core/errors'
import { addressOf, sameService, SERVICES, urlProblem, type AssistantSettings, type AssistantStatus, type AssistantTurn } from '../shared/assistant'
import { canEncrypt } from './profiles'
import { inFolder, JsonFile } from './store'

interface Stored extends AssistantSettings {
  /** Encrypted with a key held in the system keychain. */
  key?: string
}

const BLANK: Stored = { service: 'claude', url: '', model: '' }
const MAX_TOKENS = 16_000
// These may decline a harmless question by mistake. The service then lets another model answer in the same request.
const FALLS_BACK = /^claude-(?:opus-5(?:-[56])?|sonnet-5-[56]|fable-5(?:-[12])?)$/

function parse(raw: unknown): Stored {
  const r = (raw ?? {}) as Partial<Stored>
  if (!r.service || !Object.hasOwn(SERVICES, r.service)) return BLANK
  const text = (value: unknown): string => (typeof value === 'string' && value.length <= 2000 ? value.trim() : '')
  return { service: r.service, url: text(r.url), model: text(r.model), ...(typeof r.key === 'string' ? { key: r.key } : {}) }
}

/** Asks an AI service with the person's own key. Nothing is sent until they have set it up and asked something. */
export class Assistant {
  private readonly file: JsonFile<Stored>
  private readonly running = new Map<string, AbortController>()
  /** A key that could not be saved, because this computer has no keychain. It lasts until the app closes. */
  private held: string | null = null

  constructor(folder: string) {
    this.file = new JsonFile<Stored>(inFolder(folder, 'assistant.json'), BLANK, parse)
  }

  settled(): Promise<void> { return this.file.settled() }

  status(): AssistantStatus {
    const { key, ...settings } = this.file.get()
    const hasKey = key !== undefined || this.held !== null
    return { ...settings, hasKey, ready: settings.model !== '' && (SERVICES[settings.service].key !== 'needed' || hasKey) }
  }

  /** An empty key keeps the one there is. */
  async save(settings: AssistantSettings, key: string): Promise<AssistantStatus> {
    const next = parse(settings)
    const before = this.file.get()
    const problem = urlProblem(addressOf(next), key !== '')
    if (problem) throw new DbError(problem)
    delete next.key
    if (key) {
      this.held = null
      if (await canEncrypt()) next.key = (await safeStorage.encryptStringAsync(key)).toString('base64')
      else this.held = key
    } else if (sameService(before, next)) {
      if (before.key) next.key = before.key
    } else this.held = null
    await this.file.set(next)
    return this.status()
  }

  async forget(): Promise<AssistantStatus> {
    this.held = null
    await this.file.set(BLANK)
    return this.status()
  }

  private async key(settings: AssistantSettings, typed = ''): Promise<string> {
    if (typed) return typed
    const stored = this.file.get()
    if (!sameService(stored, settings)) return ''
    if (this.held !== null) return this.held
    if (!stored.key) return ''
    try {
      return (await safeStorage.decryptStringAsync(Buffer.from(stored.key, 'base64'))).result
    } catch {
      throw new DbError('The saved key could not be unlocked from the keychain. Enter it again in the settings of the assistant.', { code: 'KEYCHAIN' })
    }
  }

  private claude(apiKey: string): Anthropic {
    const baseURL = (app.isPackaged ? undefined : process.env['DB_CLIENT_CLAUDE_URL']) ?? SERVICES.claude.url
    // Without these, the package would also look for keys and addresses in the environment.
    return new Anthropic({ apiKey, authToken: null, baseURL, fetch: send, maxRetries: 1 })
  }

  private async post(settings: AssistantSettings, key: string, path: string, signal: AbortSignal, body?: unknown): Promise<Response> {
    const address = addressOf(settings)
    const problem = urlProblem(address, key !== '')
    if (problem) throw new DbError(problem)
    let answer: Response
    try {
      answer = await send(`${address}${path}`, {
        method: body ? 'POST' : 'GET', signal, headers: { accept: 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
      })
    } catch (error) {
      if (signal.aborted) throw error
      throw new DbError(settings.service === 'ollama' ? 'Ollama does not answer on this computer. Start it, then try again.' : `${new URL(address).host} could not be reached. Check the address and your internet connection.`, { code: 'AI_UNREACHABLE' })
    }
    if (answer.ok) return answer
    const text = await answer.text().catch(() => '')
    let message = ''
    try { const e = (JSON.parse(text) as { error?: string | { message?: string } }).error; message = typeof e === 'string' ? e : (e?.message ?? '') } catch { /* Not every service answers in JSON. */ }
    throw refused(answer.status, message)
  }

  /** The models that this key can use, the best known first. */
  async models(settings: AssistantSettings, typed: string): Promise<string[]> {
    const wanted = parse(settings)
    const key = await this.key(wanted, typed)
    const signal = AbortSignal.timeout(20_000)
    if (wanted.service === 'claude') {
      if (!key) throw new DbError('Enter your API key first.')
      try {
        const names: string[] = []
        for await (const model of this.claude(key).models.list({ limit: 100 }, { signal })) names.push(model.id)
        return names
      } catch (error) { throw explain(error) }
    }
    const { data } = (await (await this.post(wanted, key, '/models', signal)).json()) as { data?: { id?: unknown }[] }
    const names = (data ?? []).flatMap((m) => (typeof m.id === 'string' ? [m.id] : []))
    // OpenAI lists everything it has, also models for pictures, speech and search.
    return names.filter((n) => wanted.service !== 'openai' || (/^(?:gpt|o\d|chat)/.test(n) && !/audio|realtime|image|tts|transcribe|instruct|search|embedding/.test(n))).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  }

  /** Answers the last of the turns. `onText` gets each new piece. */
  async ask(id: string, system: string, turns: AssistantTurn[], onText: (text: string) => void): Promise<string> {
    const settings = this.file.get()
    if (!this.status().ready) throw new DbError('Set up the assistant first.', { code: 'AI_NOT_SET_UP' })
    const key = await this.key(settings)
    const job = new AbortController()
    this.running.set(id, job)
    let text = ''
    const add = (piece: string): void => { if (piece) { text += piece; onText(piece) } }
    try {
      if (settings.service === 'claude') await this.askClaude(settings.model, key, system, turns, add, job.signal)
      else await this.askOther(settings, key, system, turns, add, job.signal)
      if (!text.trim()) throw new DbError('The answer was empty. Try to ask in another way.')
      return text
    } catch (error) {
      if (job.signal.aborted) return text
      throw explain(error)
    } finally {
      this.running.delete(id)
    }
  }

  stop(id: string): void { this.running.get(id)?.abort() }
  stopAll(): void { for (const job of this.running.values()) job.abort() }

  private async askClaude(model: string, key: string, system: string, turns: AssistantTurn[], add: (text: string) => void, signal: AbortSignal): Promise<void> {
    const body = {
      model, max_tokens: MAX_TOKENS,
      // The tables stay the same from one question to the next, so they are read from the cache.
      system: [{ type: 'text' as const, text: system, cache_control: { type: 'ephemeral' as const } }],
      messages: turns.map((t) => ({ role: t.role, content: t.text })),
    }
    const client = this.claude(key)
    const stream = FALLS_BACK.test(model)
      ? client.beta.messages.stream({ ...body, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
      : client.messages.stream(body, { signal })
    for await (const event of stream) if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') add(event.delta.text)
    ending((await stream.finalMessage()).stop_reason)
  }

  private async askOther(settings: AssistantSettings, key: string, system: string, turns: AssistantTurn[], add: (text: string) => void, signal: AbortSignal): Promise<void> {
    const answer = await this.post(settings, key, '/chat/completions', signal, {
      model: settings.model, stream: true, messages: [{ role: 'system', content: system }, ...turns.map((t) => ({ role: t.role, content: t.text }))],
    })
    const reader = answer.body!.pipeThrough(new TextDecoderStream()).getReader()
    let rest = ''
    for (;;) {
      const { done, value } = await reader.read()
      rest += value ?? '\n'
      const lines = rest.split(/\r?\n/)
      rest = lines.pop()!
      for (const line of lines) {
        const data = /^data:\s*(.*)$/.exec(line)?.[1]
        if (!data || data === '[DONE]') continue
        const piece = JSON.parse(data) as { error?: { message?: string }; choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[] }
        if (piece.error) throw new DbError(piece.error.message || 'The service stopped answering.')
        add(piece.choices?.[0]?.delta?.content ?? '')
        const reason = piece.choices?.[0]?.finish_reason
        if (reason) ending(reason === 'length' ? 'max_tokens' : reason === 'content_filter' ? 'refusal' : 'end_turn')
      }
      if (done) return
    }
  }
}

const send: typeof fetch = (input, init) => net.fetch(input as string, { ...init, credentials: 'omit' } as Parameters<typeof net.fetch>[1])

function ending(reason: string | null): void {
  if (reason === 'refusal') throw new DbError('The model declined to answer this. Ask in another way, or choose another model.')
  if (reason === 'max_tokens') throw new DbError('The answer got too long and was cut off. Ask for less at once.')
}

function refused(status: number, message: string): DbError {
  if (status === 401) return new DbError('The service did not accept this API key.', { code: 'AI_KEY' })
  if (status === 402 || /credit balance|insufficient_quota|exceeded your current quota/i.test(message)) return new DbError('There is no credit left on this API key. Add some at the service.', { code: 'AI_CREDIT', ...(message ? { detail: message } : {}) })
  if (status === 404) return new DbError('The service does not know this model or address. Choose another model.', { ...(message ? { detail: message } : {}) })
  if (status === 429) return new DbError('Too many questions at once for this key. Wait a moment, then ask again.')
  if (status >= 500) return new DbError('The service has a problem at the moment. Try again in a while.')
  return new DbError(message || `The service answered with an error (${status}).`)
}

function explain(error: unknown): unknown {
  if (error instanceof Anthropic.APIConnectionError) return new DbError('Claude could not be reached. Check your internet connection.', { code: 'AI_UNREACHABLE' })
  if (error instanceof Anthropic.APIError) {
    const said = (error.error as { error?: { message?: string } } | undefined)?.error?.message
    return refused(error.status ?? 500, said ?? error.message)
  }
  return error
}
