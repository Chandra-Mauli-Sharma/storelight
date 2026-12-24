import { expect, it } from 'vitest'
import { awsSection, signAws } from '../../src/core/aws'
import { columnsFor, readDynamoError } from '../../src/core/dynamo'
import { attributeOf, browseDynamo, cellText, changeDynamo, countDynamo, createDynamo, dynamoColumn, DynamoSyntaxError, judgeDynamo, lift, parseOperation, partiql, regionOf, rowDynamo, selectedNames, splitDynamo, tableIn, type Attribute } from '../../src/shared/dynamo'
import { findParams } from '../../src/shared/params'
import { privacyObjection } from '../../src/shared/privacy'
import { aiReadObjection, readOnlyObjection } from '../../src/shared/sql'
import type { BrowseRequest, TableDetail } from '../../src/shared/types'
import { parseConnectionUrl } from '../../src/shared/url'

const orders: TableDetail = {
  schema: 'local', name: 'or"ders', kind: 'table', indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['customer', 'n'],
  columns: [dynamoColumn('customer', 'string', { primaryKey: true, nullable: false }), dynamoColumn('n', 'number', { primaryKey: true, nullable: false }), dynamoColumn('total', 'number'), dynamoColumn('tags', 'string set'), dynamoColumn('mixed', 'mixed'), dynamoColumn('made', 'null'), dynamoColumn('raw', 'binary')],
}
const request = (extra: Partial<BrowseRequest>): BrowseRequest => ({ schema: '', table: '', filters: [], rawWhere: '', sort: null, limit: 10, offset: 0, ...extra })

it('signs a request as AWS does in its own examples', () => {
  const signed = signAws({ id: 'AKIDEXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }, { region: 'us-east-1', service: 'service', body: '', headers: { host: 'example.amazonaws.com' }, now: new Date('2015-08-30T12:36:00Z') })
  expect(signed['authorization']).toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b')
  expect(signAws({ id: 'a', secret: 'b', token: 'c' }, { region: 'x', service: 'y', body: '', headers: { host: 'z' } })['authorization']).toContain('SignedHeaders=host;x-amz-date;x-amz-security-token')
})

it('reads the files of the AWS tools', () => {
  const file = '[default]\naws_access_key_id=A\n# no\n[profile work]\nregion = ap-south-1\ns3 =\n  max_queue_size = 5\nsso_session = my\n[work2]\nregion=x'
  expect(awsSection(file, 'work')).toEqual({ region: 'ap-south-1', s3: '', sso_session: 'my' })
  expect(awsSection(file, 'default')).toEqual({ aws_access_key_id: 'A' })
  expect(awsSection(file, 'nobody')).toEqual({})
})

it('shows values and reads them back', () => {
  const all: [Attribute, string, string][] = [
    [{ S: "it's" }, 'string', "it's"], [{ N: '12345678901234567890.123' }, 'number', '12345678901234567890.123'], [{ BOOL: true }, 'boolean', 'true'], [{ B: 'AP8=' }, 'binary', '0x00ff'],
    [{ SS: ['a', 'b'] }, 'string set', '["a","b"]'], [{ NS: ['1', '9007199254740993'] }, 'number set', '[1, 9007199254740993]'], [{ BS: ['AP8='] }, 'binary set', '["0x00ff"]'],
    [{ L: [{ N: '1' }, { S: 'x' }, { NULL: true }] }, 'list', '[1, "x", null]'],
    [{ M: { a: { M: { b: { SS: ['x'] } } }, c: { B: 'AP8=' }, d: { N: '9007199254740993' } } }, 'map', '{"a": {"b": {"$set": ["x"]}}, "c": {"$binary": "AP8="}, "d": 9007199254740993}'],
    [{ S: '5' }, 'mixed', '"5"'], [{ N: '5' }, 'mixed', '5'], [{ SS: ['5'] }, 'mixed', '{"$set": ["5"]}'],
  ]
  for (const [value, type, cell] of all) {
    expect(cellText(value, type)).toBe(cell)
    expect(attributeOf(cell, type)).toEqual(value)
  }
  expect(attributeOf('Pune', 'null')).toEqual({ S: 'Pune' })
  expect(cellText(undefined, 'string')).toBeNull()
  for (const [cell, type, said] of [['x', 'number', 'is not a number'], ['Pune', 'mixed', 'in double quotes'], ['[]', 'string set', 'cannot be empty'], ['[1]', 'string set', 'is not a string set'], ['5', 'map', 'is not a map']] as const) expect(() => attributeOf(cell, type, 'c'), cell).toThrow(said)
  expect(partiql({ M: { "a'b": { L: [{ BOOL: false }, { NULL: true }, { NS: ['1', '2'] }] } } })).toBe("{'a''b': [false, null, <<1, 2>>]}")
})

it('sends long values and bytes beside the statement', () => {
  expect(lift("SELECT * FROM t WHERE a = 'x';")).toEqual({ statement: "SELECT * FROM t WHERE a = 'x'", parameters: [] })
  const long = "it's ".repeat(2000)
  const item = `{'a': ${partiql({ S: long })}, 'n': -1.5e-3, 'raw': \`{{AP8=}}\`, 'deep': {'x': [${partiql({ S: long })}, <<1, 2>>]}}`
  expect(lift(`INSERT INTO "t" VALUE ${item}`)).toEqual({ statement: `INSERT INTO "t" VALUE {'a': ?, 'n': -1.5e-3, 'raw': ?, 'deep': ?}`, parameters: [{ S: long }, { B: 'AP8=' }, { M: { x: { L: [{ S: long }, { NS: ['1', '2'] }] } } }] })
  expect(lift('UPDATE "t" SET "raw" = `{{AP8=}}` SET "n" = 5 WHERE "k" = `{{AAE=}}` AND "n" IN [1, 2]')).toEqual({ statement: 'UPDATE "t" SET "raw" = ? SET "n" = 5 WHERE "k" = ? AND "n" IN [1, 2]', parameters: [{ B: 'AP8=' }, { B: 'AAE=' }] })
  expect(lift('DELETE FROM "t" WHERE "k" IN [`{{AP8=}}`, `{{AAE=}}`]').parameters).toHaveLength(2)
})

it('splits scripts of statements and operations', () => {
  const script = `-- first\nSELECT * FROM "a;b" WHERE x = ';';\nScan { "TableName": "t}", "Limit": 1 }\nListTables\n;/* c */ GetItem\n{ "Key": {} };INSERT INTO t VALUE {'a': 1}`
  expect(splitDynamo(script).map((s) => s.sql)).toEqual([`-- first\nSELECT * FROM "a;b" WHERE x = ';'`, 'Scan { "TableName": "t}", "Limit": 1 }', 'ListTables', '/* c */ GetItem\n{ "Key": {} }', "INSERT INTO t VALUE {'a': 1}"])
  for (const s of splitDynamo(script)) expect(script.slice(s.start, s.end)).toBe(s.sql)
  expect(splitDynamo('-- nothing\n;')).toEqual([])
  expect(parseOperation('-- x\nListTables')).toEqual({ name: 'ListTables', body: '{}' })
  expect(parseOperation('SELECT * FROM t')).toBeNull()
  expect(() => parseOperation('Scan { no }')).toThrow(DynamoSyntaxError)
})

it('knows what a statement does', () => {
  const effect = (sql: string) => judgeDynamo(sql).effect
  for (const sql of ['select * from t', 'Scan {}', 'Query {}', 'BatchGetItem {}', 'DescribeTable {}', 'ListTables', "EXISTS(SELECT * FROM t WHERE a = 1)"]) expect(effect(sql), sql).toBe('read')
  for (const sql of ['INSERT INTO t VALUE {}', 'PutItem {}', 'BatchWriteItem {}', 'TransactWriteItems {}', 'DeleteItem {}']) expect(effect(sql), sql).toBe('write')
  for (const sql of ['CreateTable {}', 'DeleteTable {}', 'UpdateTable {}', 'UpdateTimeToLive {}']) expect(effect(sql), sql).toBe('schema')
  // These carry statements of their own.
  for (const sql of ['ExecuteStatement {}', 'BatchExecuteStatement {}', 'ExecuteTransaction {}', 'ImportTable {}', '']) expect(effect(sql), sql).toBe('unknown')
  expect(readOnlyObjection('PutItem {}', 'dynamo')).toBeTruthy()
  expect(aiReadObjection('SELECT * FROM t', 'dynamo')).toBeNull()
  expect(aiReadObjection('ExecuteStatement { "Statement": "DELETE FROM t" }', 'dynamo')).toContain('not a read')
  expect(judgeDynamo('DeleteTable {}').dangers).toHaveLength(1)
})

it('keeps private names away from AI tools', () => {
  const hidden = { tables: ['payroll'], columns: ['email'] }
  const no = (sql: string) => privacyObjection(sql, 'dynamo', hidden)
  expect(no('SELECT "customer" FROM orders')).toBeNull()
  expect(no('DescribeTable { "TableName": "orders" }')).toBeNull()
  for (const sql of ['SELECT * FROM orders', 'SELECT "email" FROM orders', 'SELECT "a" FROM payroll', "SELECT a FROM orders WHERE email = 'x'", 'Scan { "TableName": "orders" }', '-- x\nScan { "TableName": "orders" }']) expect(no(sql), sql).toBeTruthy()
})

it('browses, counts and changes items', () => {
  const where = (extra: Partial<BrowseRequest>) => browseDynamo(request(extra), orders).replace('SELECT * FROM "or""ders"', '')
  expect(where({})).toBe('')
  expect(where({ filters: [{ column: 'customer', op: '=', value: "o'a" }, { column: 'n', op: 'in', value: '1, 2' }], rawWhere: '"total" > 5 -- x' })).toBe(` WHERE "customer" = 'o''a' AND "n" IN [1, 2] AND ("total" > 5 -- x\n)`)
  expect(where({ filters: [{ column: 'tags', op: 'contains', value: 'a' }, { column: 'mixed', op: '!=', value: '5' }, { column: 'made', op: 'is null', value: '' }] })).toBe(` WHERE contains("tags", 'a') AND "mixed" <> 5 AND ("made" IS MISSING OR "made" IS NULL)`)
  expect(where({ filters: [{ column: 'customer', op: '=', value: 'a' }], sort: { column: 'n', descending: true } })).toBe(` WHERE "customer" = 'a' ORDER BY "n" DESC`)
  expect(() => where({ sort: { column: 'n', descending: true } })).toThrow('Filter first with customer')
  expect(() => where({ sort: { column: 'total', descending: true } })).toThrow('cannot sort by total')
  expect(countDynamo(request({}), orders)).toBe('Scan { "TableName": "or\\"ders", "Select": "COUNT" }')
  expect(countDynamo(request({ rawWhere: 'n = 1' }), orders)).toBe('SELECT "customer", "n" FROM "or""ders" WHERE (n = 1\n)')
  const key = { customer: 'a', n: '1' }
  expect(changeDynamo({ type: 'update', key, set: { total: '5', tags: null, made: 'now' }, before: { total: '4', tags: '["a"]', made: null } }, orders))
    .toBe(`UPDATE "or""ders" SET "total" = 5 REMOVE "tags" SET "made" = 'now' WHERE "customer" = 'a' AND "n" = 1 AND "total" = 4 AND ("made" IS MISSING OR "made" IS NULL)`)
  expect(changeDynamo({ type: 'delete', key }, orders)).toBe(`DELETE FROM "or""ders" WHERE "customer" = 'a' AND "n" = 1`)
  expect(changeDynamo({ type: 'insert', values: { ...key, total: null, raw: '0x00ff' } }, orders)).toBe(`INSERT INTO "or""ders" VALUE {'customer': 'a', 'n': 1, 'raw': \`{{AP8=}}\`}`)
  expect(() => changeDynamo({ type: 'update', key, set: { n: '2' }, before: {} }, orders)).toThrow('part of the key')
  expect(rowDynamo(['5'], ['total'], { ...orders, columns: orders.columns.map((c) => ({ ...c, autoIncrement: c.name === 'customer' })) })).toMatch(/VALUE \{'customer': '[\da-f-]{36}', 'total': 5\}/)
  expect(JSON.parse(createDynamo('t', [{ name: 'a', type: 'string' }, { name: 'b', type: 'number' }]).slice(12))).toMatchObject({ KeySchema: [{ AttributeName: 'a', KeyType: 'HASH' }, { AttributeName: 'b', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeType: 'S' }, { AttributeType: 'N' }] })
})

it('finds names in statements, and puts keys first', () => {
  expect(selectedNames('SELECT a, "b"."c", l[1] FROM t')).toEqual(['a', 'c', 'l[1]'])
  expect(selectedNames('SELECT * FROM t')).toBeNull()
  expect(tableIn('UPDATE "a""b" SET x = 1')).toBe('a"b')
  expect(tableIn('DELETE FROM t WHERE a = 1')).toBe('t')
  expect(columnsFor([{ z: { S: '' }, k: { S: '' }, a: { N: '1' } }, { a: { S: '' }, b: { NULL: true } }], ['k']).map((c) => `${c.name} ${c.type}`)).toEqual(['k string', 'a mixed', 'b null', 'z string'])
  expect(findParams(`SELECT * FROM t WHERE a = :who AND b = {'x':y}`, 'dynamo').map((p) => p.name)).toEqual(['who'])
})

it('says what went wrong', () => {
  const said = (type: string, more = {}) => readDynamoError(400, JSON.stringify({ __type: `com.amazonaws.dynamodb.v20120810#${type}`, message: 'm', ...more }))
  expect(said('UnrecognizedClientException').info.code).toBe('AUTHENTICATION_FAILED')
  expect(said('TransactionCanceledException', { CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }] })).toMatchObject({ message: expect.stringContaining('changed or deleted by someone else'), info: { code: 'ROW_CONFLICT', detail: 'It is change 2.' } })
  expect(readDynamoError(200, '<html>').message).toBe('This is not DynamoDB.')
})

it('reads addresses', () => {
  for (const host of ['ap-south-1', 'dynamodb.ap-south-1.amazonaws.com', 'AP-SOUTH-1']) expect(regionOf(host), host).toBe('ap-south-1')
  expect(regionOf('us-gov-west-1')).toBe('us-gov-west-1')
  for (const host of ['localhost', '127.0.0.1', 'db-1.example.com', 'my-host-1x']) expect(regionOf(host), host).toBeNull()
  expect(parseConnectionUrl('dynamodb://ap-south-1?profile=work')).toMatchObject({ engine: 'dynamo', host: 'ap-south-1', options: 'profile=work', tls: { mode: 'verify' } })
  expect(parseConnectionUrl('dynamodb://key:se%2Fcret@localhost:8000?region=eu-west-1')).toMatchObject({ engine: 'dynamo', host: 'localhost', port: 8000, user: 'key', password: 'se/cret', options: 'region=eu-west-1', tls: { mode: 'prefer' } })
  expect(parseConnectionUrl('https://dynamodb.us-east-1.amazonaws.com')).toMatchObject({ engine: 'dynamo', host: 'us-east-1' })
  expect(parseConnectionUrl('arn:aws:dynamodb:us-east-2:123456789012:table/orders')).toMatchObject({ engine: 'dynamo', host: 'us-east-2' })
})
