import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { deliver } from '../../src/main/deliver'
import { placeProblem, type PlaceInput } from '../../src/shared/places'
import { mailServer, type Mailbox } from '../mailServer'

let hooks: Server
let url: string
let answer: [number, string] = [200, 'ok']
const got: { url: string; body: Record<string, unknown> }[] = []
let box: Mailbox
let folder: string

beforeAll(async () => {
  hooks = createServer((q, r) => { let all = ''; q.on('data', (b: Buffer) => { all += b.toString() }); q.on('end', () => { got.push({ url: q.url!, body: JSON.parse(all) as Record<string, unknown> }); r.writeHead(answer[0], answer[0] === 302 ? { location: 'https://example.com' } : {}); r.end(answer[1]) }) })
  await new Promise<void>((done) => hooks.listen(0, '127.0.0.1', done))
  url = `http://127.0.0.1:${(hooks.address() as AddressInfo).port}`
  box = await mailServer()
  folder = await mkdtemp(join(tmpdir(), 'places-'))
})
afterAll(async () => { hooks.close(); box.close(); await rm(folder, { recursive: true, force: true }) })

const message = { title: 'Orders & <!channel>', body: '12 is above 10' }

it('writes to Slack without calling anybody', async () => {
  await deliver({ kind: 'slack' }, `${url}/services/x`, message, fetch)
  expect(got.pop()!.body).toMatchObject({ text: 'Orders &amp; &lt;!channel&gt;: 12 is above 10', blocks: [{ type: 'header', text: { type: 'plain_text', text: 'Orders & <!channel>' } }, { type: 'section', text: { type: 'plain_text', text: '12 is above 10' } }] })
  answer = [404, 'no_service']
  await expect(deliver({ kind: 'slack' }, url, message, fetch)).rejects.toThrow('Make a new one in Slack')
  answer = [302, '']
  await expect(deliver({ kind: 'slack' }, url, message, fetch)).rejects.toThrow()
})

it('writes a card to Teams, and sees a refusal that is answered as a success', async () => {
  got.length = 0
  answer = [202, '']
  await deliver({ kind: 'teams' }, url, message, fetch)
  expect(got[0]!.body).toMatchObject({ type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard' } }] })
  expect(JSON.stringify(got[0]!.body)).toContain('12 is above 10')
  answer = [200, 'Webhook message delivery failed with error: Microsoft Teams endpoint returned HTTP error 429']
  await expect(deliver({ kind: 'teams' }, url, message, fetch)).rejects.toThrow('Teams answered 429.')
})

it('sends an email with a file, and says when the password is wrong', async () => {
  const file = join(folder, 'Orders.csv')
  await writeFile(file, 'n\n7\n')
  const mail = { to: 'asha@shop.test, omar@shop.test', from: 'storelight@shop.test', host: '127.0.0.1', port: box.port, user: 'me' }
  await deliver({ kind: 'email', mail }, box.password, { title: 'Orders\r\nBcc: x@evil.test', body: '1 row', file }, fetch)
  const sent = box.mails[0]!
  expect(sent.to).toEqual(['asha@shop.test', 'omar@shop.test'])
  expect(sent.text).toMatch(/^Subject: Orders Bcc: x@evil\.test\r?$/m)
  expect(sent.text).toContain('filename=Orders.csv')
  expect(sent.text).toContain('1 row')
  await expect(deliver({ kind: 'email', mail }, 'wrong', message, fetch)).rejects.toThrow('refused the user name or password')
  await expect(deliver({ kind: 'email', mail: { ...mail, port: 1 } }, 'x', message, fetch)).rejects.toThrow('cannot be reached')
})

it('sends no password to a server elsewhere that offers no encryption', async () => {
  const mail = { to: 'a@shop.test', from: 'b@shop.test', host: '0.0.0.0', port: box.port, user: 'me' }
  const before = box.mails.length
  const tries = box.signIns
  await expect(deliver({ kind: 'email', mail: mail }, box.password, message, fetch)).rejects.toThrow()
  expect([box.mails.length, box.signIns]).toEqual([before, tries])
})

it('checks what was entered', () => {
  const slack: PlaceInput = { id: 'a', name: '#sales', kind: 'slack', secret: 'https://hooks.slack.com/services/T0/B0/x' }
  expect(placeProblem(slack)).toBeNull()
  expect(placeProblem({ ...slack, name: ' ' })).toBe('Enter a name.')
  for (const secret of ['hello', 'http://hooks.slack.com/services/a', 'https://hooks.slack.com.evil.test/services/a', 'https://example.com/services/a']) expect(placeProblem({ ...slack, secret }), secret).not.toBeNull()
  expect(placeProblem({ ...slack, kind: 'teams', secret: 'https://a.b.environment.api.powerplatform.com/workflows/x' })).toBeNull()
  const mail = { to: 'a@b.test', from: 'c@d.test', host: 'smtp.test', port: 587, user: '' }
  const email: PlaceInput = { id: 'b', name: 'Finance', kind: 'email', secret: '', mail }
  expect(placeProblem(email)).toBeNull()
  for (const part of [{ to: '' }, { to: 'nobody' }, { from: 'x' }, { host: 'https://smtp.test' }, { port: 0 }]) expect(placeProblem({ ...email, mail: { ...mail, ...part } }), JSON.stringify(part)).not.toBeNull()
})
