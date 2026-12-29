import { expect, it } from 'vitest'
import { connectionText, publicationSql, subscriptionSql, withoutPassword, type SubscriptionDraft } from '../../src/shared/replication'
import { redact } from '../../src/shared/sql'

const draft: SubscriptionDraft = { name: 's', host: 'db.example.com', port: '5432', database: 'my shop', user: 'sender', password: `a'b\\c d`, more: '', publications: 'one, two,one', copy: false, enabled: false }

it('hides the password wherever the connection of a subscription is shown', () => {
  expect(connectionText(draft)).toBe(`host=db.example.com port=5432 dbname='my shop' user=sender password='a\\'b\\\\c d'`)
  expect(withoutPassword(connectionText(draft))).toBe("host=db.example.com port=5432 dbname='my shop' user=sender password=***")
  expect(withoutPassword('postgresql://sender:se:cret@h/db?password=x&a=b')).toBe('postgresql://sender:***@h/db?password=***&a=b')
  expect(subscriptionSql(draft, true)[0]).not.toContain('b\\')
  const [sql] = subscriptionSql(draft)
  expect(sql).toMatch(/PUBLICATION "?one"?, "?two"? WITH \(copy_data = false, enabled = false\)$/)
  expect(redact(sql!, 'postgres')).toMatch(/CONNECTION '\*\*\*' PUBLICATION/)
  expect(redact("CREATE TABLE t (a int) ENGINE=FEDERATED CONNECTION='mysql://u:pw@h/d/t'", 'mysql')).not.toContain('pw')
})
it('takes out the last tables of a publication', () => {
  const before = { name: 'p', all: false, schemas: [], changes: ['insert' as const], tables: [{ schema: 'public', name: 'T', columns: ['a'], filter: 'a > 1' }] }
  expect(publicationSql(before, { ...before, tables: [] })).toEqual([expect.stringMatching(/^ALTER PUBLICATION "?p"? DROP TABLE "?public"?\."T"$/)])
})
