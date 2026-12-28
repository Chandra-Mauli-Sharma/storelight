/** Sends one message to Slack, Microsoft Teams or a mail server. */
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { DbError } from '../core/errors'
import { addressesOf, type MailServer, type PlaceKind, type PlaceMessage } from '../shared/places'

const WAIT_MS = 20_000
/** Mail servers refuse larger ones. */
const MAX_FILE = 15 * 1024 * 1024
const isLocal = (host: string): boolean => /^(?:localhost|127(?:\.\d+){3}|::1)$/i.test(host)
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** As plain text, so that nothing in a value becomes a link or calls a whole channel. */
export const slackBody = ({ title, body }: PlaceMessage): object => ({
  text: clip(`${title}: ${body}`, 3000).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  blocks: [
    { type: 'header', text: { type: 'plain_text', text: clip(title, 150), emoji: false } },
    { type: 'section', text: { type: 'plain_text', text: clip(body, 3000), emoji: false } },
  ],
})
const run = (text: string, more: object = {}): object => ({ type: 'RichTextBlock', inlines: [{ type: 'TextRun', text, ...more }] })
export const teamsBody = ({ title, body }: PlaceMessage): object => ({
  type: 'message',
  attachments: [{
    contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null,
    content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.2', body: [run(clip(title, 200), { weight: 'Bolder', size: 'Medium' }), run(clip(body, 3000))] },
  }],
})

const SLACK_SAYS: Record<string, string> = {
  no_service: 'This webhook was turned off or removed. Make a new one in Slack.', no_active_hooks: 'This webhook was turned off. Make a new one in Slack.', invalid_token: 'Slack does not know this address. Copy it again.',
  no_team: 'Slack does not know this address. Copy it again.', channel_not_found: 'The channel no longer exists.', channel_is_archived: 'The channel is archived.', action_prohibited: 'An admin of your Slack does not allow this.', team_disabled: 'This Slack workspace is no longer active.',
}

async function post(kind: 'slack' | 'teams', url: string, message: PlaceMessage, send: typeof fetch): Promise<void> {
  const answer = await send(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(kind === 'slack' ? slackBody(message) : teamsBody(message)), redirect: 'error', signal: AbortSignal.timeout(WAIT_MS) })
  const text = (await answer.text()).slice(0, 2000).trim()
  // Connectors of Teams answer 200 also when they refuse.
  if (answer.ok && !/HTTP error \d+/.test(text)) return
  if (kind === 'slack') throw new DbError(SLACK_SAYS[text] ?? `Slack answered ${answer.status}${text ? `: ${clip(text, 200)}` : ''}.`)
  throw new DbError(answer.status === 401 || answer.status === 403 || answer.status === 404 ? 'Teams does not take messages at this address. Check that its workflow is turned on, and that anyone may trigger it.' : `Teams answered ${/HTTP error (\d+)/.exec(text)?.[1] ?? answer.status}.`)
}

async function mail({ to, from, host, port, user }: MailServer, password: string, message: PlaceMessage): Promise<void> {
  const { createTransport } = await import('nodemailer')
  const size = message.file ? (await stat(message.file)).size : 0
  const fits = size <= MAX_FILE
  // Port 465 is encrypted from the start. On any other, the server has to switch before a password or a message goes out.
  const server = createTransport({
    host, port, secure: port === 465, requireTLS: port !== 465 && !isLocal(host), ignoreTLS: port !== 465 && isLocal(host),
    ...(user ? { auth: { user, pass: password } } : {}), connectionTimeout: WAIT_MS, greetingTimeout: WAIT_MS, socketTimeout: 60_000, disableUrlAccess: true,
  })
  try {
    await server.sendMail({
      from, to: addressesOf(to), subject: message.title.replace(/[\r\n]+/g, ' '), text: `${message.body}${fits ? '' : '\n\nThe file is too large for an email. It is on the computer that ran this.'}\n\nSent by Storelight\n`,
      ...(message.file && fits ? { attachments: [{ path: message.file, filename: basename(message.file) }] } : {}),
    })
  } catch (error) {
    const { code, message: said } = error as Error & { code?: string }
    throw new DbError(code === 'EAUTH' ? 'The mail server refused the user name or password. Gmail and Outlook want an app password here, not your own.'
      : code === 'ETLS' ? 'The mail server does not offer encryption on this port. Try port 465 or 587.'
      : code === 'EDNS' || code === 'ENOTFOUND' ? `There is no mail server called ${host}.` : code === 'ETIMEDOUT' || code === 'ECONNECTION' || code === 'ESOCKET' ? `The mail server cannot be reached. ${said}` : said)
  } finally { server.close() }
}

export const deliver = (to: { kind: PlaceKind; mail?: MailServer }, secret: string, message: PlaceMessage, send: typeof fetch): Promise<void> =>
  to.kind === 'email' ? mail(to.mail!, secret, message) : post(to.kind, secret, message, send)
