import Anthropic from '@anthropic-ai/sdk'
import { app, net } from 'electron'
import { DbError, toErrorInfo } from '../core/errors'
import { picturesOf, addressOf, MAX_STEPS, sameService, SERVICES, urlProblem, type AssistantSettings, type AssistantStatus, type AssistantTurn } from '../shared/assistant'
import { isEmbedder, type Embedder } from '../shared/nearest'
import { canEncrypt, decrypt, encrypt } from './vault'
import { inFolder, JsonFile } from './store'

interface Stored extends AssistantSettings {
  /** Encrypted with a key held in the system keychain. */
  key?: string
  /** Connections on which it may run queries that only read. */
  explores: string[]
}

/** One question while it is being answered. */
interface Talk {
  add: (text: string) => void
  signal: AbortSignal
  /** What it may use. Empty when the person allowed nothing. */
  tools: { name: string; description: string; input: Record<string, unknown> }[]
  run: (tool: string, input: unknown) => Promise<{ text: string; failed: boolean }>
}
/** A tool with what it does. An error is told to the model. */
export interface Tool { name: string; description: string; input: Record<string, unknown>; run(input: unknown, signal: AbortSignal): Promise<string> }

const BLANK: Stored = { service: 'claude', url: '', model: '', explores: [] }
const MAX_TOKENS = 16_000
// These may decline a harmless question by mistake. The service then lets another model answer in the same request.
const FALLS_BACK = /^claude-(?:opus-5(?:-[56])?|sonnet-5-[56]|fable-5(?:-[12])?)$/

function parse(raw: unknown): Stored {
  const r = (raw ?? {}) as Partial<Stored>
  if (!r.service || !Object.hasOwn(SERVICES, r.service)) return BLANK
  const text = (value: unknown): string => (typeof value === 'string' && value.length <= 2000 ? value.trim() : '')
  return { service: r.service, url: text(r.url), model: text(r.model), explores: Array.isArray(r.explores) ? r.explores.filter((id) => typeof id === 'string') : [], ...(typeof r.key === 'string' ? { key: r.key } : {}) }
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
    const before = this.file.get()
    const next = parse(settings)
    // Rows may go to the service that was chosen when this was allowed, and not to another one.
    next.explores = sameService(before, next) ? before.explores : []
    const problem = urlProblem(addressOf(next), key !== '')
    if (problem) throw new DbError(problem)
    delete next.key
    if (key) {
      this.held = null
      if (await canEncrypt()) next.key = await encrypt(key)
      else this.held = key
    } else if (sameService(before, next)) {
      if (before.key) next.key = before.key
    } else this.held = null
    await this.file.set(next)
    return this.status()
  }

  async setExploring(connection: string, allow: boolean): Promise<AssistantStatus> {
    const stored = this.file.get()
    await this.file.set({ ...stored, explores: [...stored.explores.filter((id) => id !== connection), ...(allow ? [connection] : [])] })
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
    return decrypt(stored.key, 'The saved key cannot be read any more. Enter it again in the settings of the assistant.')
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

  /** The service that turns texts into numbers. Claude has none, so Ollama on this computer can always be chosen. */
  private embeds(from: Embedder['from']): AssistantSettings {
    const settings = this.file.get()
    if (from === 'ollama') return settings.service === 'ollama' ? settings : { service: 'ollama', url: '', model: '' }
    if (settings.service === 'claude') throw new DbError('Claude has no models that turn a text into numbers. Choose Ollama on this computer, or another service for Ask AI.')
    return settings
  }

  async embedders(from: Embedder['from']): Promise<string[]> {
    const settings = this.embeds(from)
    const { data } = (await (await this.post(settings, await this.key(settings), '/models', AbortSignal.timeout(20_000))).json()) as { data?: { id?: unknown }[] }
    return (data ?? []).flatMap((m) => (typeof m.id === 'string' && isEmbedder(m.id) ? [m.id] : [])).sort()
  }

  async embed({ from, model }: Embedder, text: string, size: number | null): Promise<number[]> {
    if (!model.trim()) throw new DbError('Choose a model first.')
    if (!text.trim()) throw new DbError('Write what you look for first.')
    const settings = this.embeds(from)
    // These can give as many numbers as the column has.
    const fewer = size !== null && /^text-embedding-3-/.test(model) ? { dimensions: size } : {}
    const { data } = (await (await this.post(settings, await this.key(settings), '/embeddings', AbortSignal.timeout(60_000), { model, input: text, encoding_format: 'float', ...fewer })).json()) as { data?: { embedding?: unknown }[] }
    const vector = data?.[0]?.embedding
    if (!Array.isArray(vector) || !vector.every((n): n is number => typeof n === 'number')) throw new DbError(`${model} did not answer with numbers. Is it a model for embeddings?`)
    return vector
  }

  /** Answers the last of the turns. `onText` gets each new piece. */
  async ask(id: string, system: string, turns: AssistantTurn[], onText: (text: string) => void, tools: Tool[] = []): Promise<string> {
    const settings = this.file.get()
    if (!this.status().ready) throw new DbError('Set up the assistant first.', { code: 'AI_NOT_SET_UP' })
    const key = await this.key(settings)
    const job = new AbortController()
    this.running.set(id, job)
    let text = ''
    const add = (piece: string): void => { if (piece) { text += piece; onText(piece) } }
    let steps = 0
    const run: Talk['run'] = async (name, input) => {
      const tool = tools.find((t) => t.name === name)
      if (!tool) return { text: `There is no tool called ${name}.`, failed: true }
      if (input === undefined) return { text: 'The input was not valid JSON. Send it again.', failed: true }
      if (++steps > MAX_STEPS) return { text: 'You have used every step for this question. Answer with what you know, and say what is missing.', failed: true }
      try {
        return { text: await tool.run(input, job.signal), failed: false }
      } catch (error) {
        job.signal.throwIfAborted()
        const { message, hint } = toErrorInfo(error)
        return { text: [message, hint].filter(Boolean).join(' '), failed: true }
      }
    }
    const talk: Talk = { add, signal: job.signal, tools, run }
    try {
      if (settings.service === 'claude') await this.askClaude(settings.model, key, system, turns, talk)
      else await this.askOther(settings, key, system, turns, talk)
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

  private async askClaude(model: string, key: string, system: string, turns: AssistantTurn[], talk: Talk): Promise<void> {
    const messages: Anthropic.Beta.BetaMessageParam[] = turns.map((t) => { const pictures = t.role === 'user' ? picturesOf(t.pictures) : []; return { role: t.role, content: pictures.length ? [...pictures.map((p) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: p.type, data: p.data } })), { type: 'text' as const, text: t.text }] : t.text } })
    const client = this.claude(key)
    for (;;) {
      const stream = client.beta.messages.stream({
        model, max_tokens: MAX_TOKENS, messages,
        // The tables stay the same from one question to the next, so they are read from the cache.
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        ...(talk.tools.length ? { tools: talk.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input as Anthropic.Beta.BetaTool.InputSchema, eager_input_streaming: true })) } : {}),
        ...(FALLS_BACK.test(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      }, { signal: talk.signal })
      for await (const event of stream) if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') talk.add(event.delta.text)
      const message = await stream.finalMessage()
      ending(message.stop_reason)
      const calls = message.content.filter((b) => b.type === 'tool_use')
      if (message.stop_reason !== 'tool_use' || !calls.length) return
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = []
      for (const call of calls) {
        const { text, failed } = await talk.run(call.name, call.input)
        results.push({ type: 'tool_result', tool_use_id: call.id, content: text, ...(failed ? { is_error: true } : {}) })
      }
      // Everything it said goes back as it was, also the parts that are not shown.
      messages.push({ role: 'assistant', content: message.content }, { role: 'user', content: results })
      talk.add('\n\n')
    }
  }

  private async askOther(settings: AssistantSettings, key: string, system: string, turns: AssistantTurn[], talk: Talk): Promise<void> {
    const messages: Record<string, unknown>[] = [{ role: 'system', content: system }, ...turns.map((t) => { const pictures = t.role === 'user' ? picturesOf(t.pictures) : []; return { role: t.role, content: pictures.length ? [{ type: 'text', text: t.text }, ...pictures.map((p) => ({ type: 'image_url', image_url: { url: `data:${p.type};base64,${p.data}` } }))] : t.text } })]
    for (;;) {
      const { text, calls } = await this.readOther(await this.post(settings, key, '/chat/completions', talk.signal, {
        model: settings.model, stream: true, messages,
        ...(talk.tools.length ? { tools: talk.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input } })) } : {}),
      }), talk.add)
      if (!calls.length) return
      messages.push({ role: 'assistant', content: text || null, tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.input } })) })
      for (const call of calls) {
        let input: unknown
        try { input = JSON.parse(call.input || '{}') } catch { /* Said to the model below. */ }
        messages.push({ role: 'tool', tool_call_id: call.id, content: (await talk.run(call.name, input)).text })
      }
      talk.add('\n\n')
    }
  }

  private async readOther(answer: Response, add: (text: string) => void): Promise<{ text: string; calls: { id: string; name: string; input: string }[] }> {
    const reader = answer.body!.pipeThrough(new TextDecoderStream()).getReader()
    const calls: { id: string; name: string; input: string }[] = []
    let text = ''
    let rest = ''
    for (;;) {
      const { done, value } = await reader.read()
      rest += value ?? '\n'
      const lines = rest.split(/\r?\n/)
      rest = lines.pop()!
      for (const line of lines) {
        const data = /^data:\s*(.*)$/.exec(line)?.[1]
        if (!data || data === '[DONE]') continue
        const piece = JSON.parse(data) as {
          error?: { message?: string }
          choices?: { delta?: { content?: string | null; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[]
        }
        if (piece.error) throw new DbError(piece.error.message || 'The service stopped answering.')
        const choice = piece.choices?.[0]
        text += choice?.delta?.content ?? ''
        add(choice?.delta?.content ?? '')
        for (const part of choice?.delta?.tool_calls ?? []) {
          // A call comes in pieces, and some services send whole calls without a number.
          const at = part.index ?? calls.length
          const call = (calls[at] ??= { id: part.id ?? `call_${at}`, name: '', input: '' })
          call.name += part.function?.name ?? ''
          call.input += part.function?.arguments ?? ''
        }
        const reason = choice?.finish_reason
        if (reason) ending(reason === 'length' ? 'max_tokens' : reason === 'content_filter' ? 'refusal' : 'end_turn')
      }
      if (done) return { text, calls: calls.filter(Boolean) }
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
