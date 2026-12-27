import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { findConnections } from '../../src/main/bring'
import { parseProfile } from '../../src/main/validate'
import { readConnections } from '../../src/shared/bring'

const brief = (found: ReturnType<typeof readConnections>): unknown[] => found!.connections.map(({ profile: p, note }) => {
  // What is read has to be something the app can save.
  parseProfile({ ...p, id: 'x' })
  return [p.name, p.engine, p.file ?? `${p.user}@${p.host}:${p.port}/${p.database}`, p.folder ?? '', p.environment, p.readOnly, p.ssh.enabled ? `${p.ssh.user}@${p.ssh.host}:${p.ssh.port} ${p.ssh.auth} ${p.ssh.keyPath}` : '', note ?? '']
})

const DBEAVER = JSON.stringify({
  folders: { Prod: {} },
  connections: {
    a: { provider: 'mysql', driver: 'mysql8', name: 'Shop', folder: 'Prod', 'read-only': true, configuration: { host: 'db.internal', port: '3307', database: 'shop', url: 'jdbc:mysql://db.internal:3307/shop', type: 'prod', handlers: { ssh_tunnel: { type: 'TUNNEL', enabled: true, properties: { host: 'bastion', port: 2222, authType: 'PUBLIC_KEY', keyPath: '/keys/id' } } } } },
    b: { provider: 'postgresql', driver: 'postgres-jdbc', name: 'Old one', configuration: { host: 'localhost', port: '5432', database: 'app', user: 'asha', type: 'dev' } },
    c: { provider: 'sqlite', driver: 'sqlite_jdbc', name: 'File', configuration: { database: '/data/x.db', url: 'jdbc:sqlite:/data/x.db', type: 'dev' } },
    d: { provider: 'generic', driver: 'apache_hive2', name: 'Hive', configuration: { host: 'h', url: 'jdbc:hive2://h' } },
  },
})
it('reads DBeaver', () => {
  const found = readConnections('/x', DBEAVER)!
  expect(found.from).toBe('DBeaver')
  expect(found.skipped).toEqual(['Hive'])
  expect(brief(found)).toEqual([
    ['Shop', 'mysql', '@db.internal:3307/shop', 'Prod', 'production', true, '@bastion:2222 key /keys/id', 'Enter the user. Enter the SSH user'],
    ['Old one', 'postgres', 'asha@localhost:5432/app', '', 'development', false, '', ''],
    ['File', 'sqlite', '/data/x.db', '', 'development', false, '', ''],
  ])
})

const plist = (body: string): string => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><array>${body}</array></plist>`
const dict = (values: Record<string, string | number>): string => `<dict>${Object.entries(values).map(([k, v]) => `<key>${k}</key>${typeof v === 'number' ? `<integer>${v}</integer>` : `<string>${v}</string>`}`).join('\n')}<key>Empty</key><dict/><key>LimitRows</key><array/></dict>`
it('reads TablePlus and its groups', () => {
  const text = plist(dict({ ConnectionName: 'A &amp; B', Driver: 'PostgreSQL', DatabaseHost: 'h', DatabasePort: '', DatabaseUser: 'u', DatabaseName: 'd', GroupID: 'g1', Enviroment: 'production', isOverSSH: 1, ServerAddress: 'jump', ServerPort: '22', ServerUser: 'me', isUsePrivateKey: 1, ServerPrivateKeyName: 'id_rsa' })
    + dict({ ConnectionName: 'Lite', Driver: 'SQLite', DatabaseHost: '', DatabasePath: '/data/y.db', GroupID: '', Enviroment: 'local', isOverSSH: 0 }))
  const found = readConnections('/x', text, plist(dict({ ID: 'g1', Name: 'Work' })))!
  expect(brief(found)).toEqual([
    ['A & B', 'postgres', 'u@h:5432/d', 'Work', 'production', false, 'me@jump:22 key ', 'Choose the SSH key'],
    ['Lite', 'sqlite', '/data/y.db', '', 'development', false, '', ''],
  ])
})

const GRIP = `<?xml version="1.0" encoding="UTF-8"?>
<project version="4"><component name="DataSourceManagerImpl" format="xml" multifile-model="true">
<data-source source="LOCAL" name="orders@pg" uuid="1"><driver-ref>postgresql</driver-ref><synchronize>true</synchronize><jdbc-driver>org.postgresql.Driver</jdbc-driver><jdbc-url>jdbc:postgresql://pg:5433/orders</jdbc-url></data-source>
<data-source source="LOCAL" name="ms" uuid="2" read-only="true"><driver-ref>sqlserver.ms</driver-ref><jdbc-url>jdbc:sqlserver://ms:1433;database=crm</jdbc-url></data-source>
</component></project>`
it('reads DataGrip with its local file', () => {
  const local = `<project version="4"><component name="dataSourceStorageLocal"><data-source name="orders@pg" uuid="1"><secret-storage>master_key</secret-storage><user-name>olga</user-name><ssh-properties><enabled>true</enabled></ssh-properties></data-source></component></project>`
  expect(brief(readConnections('/x', GRIP, local))).toEqual([
    ['orders@pg', 'postgres', 'olga@pg:5433/orders', '', 'development', false, '', 'Uses an SSH tunnel, which has to be set up again'],
    ['ms', 'mssql', '@ms:1433/crm', '', 'development', true, '', 'Enter the user'],
  ])
})

it('reads MySQL Workbench', () => {
  const text = `<?xml version="1.0"?><data grt_format="2.0"><value type="list" content-type="object" content-struct-name="db.mgmt.Connection">
<value type="object" struct-name="db.mgmt.Connection" id="1"><link type="object" struct-name="db.mgmt.Driver" key="driver">com.mysql.rdbms.mysql.driver.native_sshtun</link><value type="string" key="hostIdentifier">x</value>
<value type="dict" key="parameterValues"><value type="string" key="hostName">127.0.0.1</value><value type="int" key="port">3306</value><value type="string" key="userName">root</value><value type="string" key="sshHost">bastion:2200</value><value type="string" key="sshUserName">dev</value><value type="string" key="sshKeyFile"></value><value type="int" key="useSSL">2</value></value>
<value type="string" key="name">Local</value></value></value></data>`
  const found = readConnections('/x', text)!
  expect(brief(found)).toEqual([['Local', 'mysql', 'root@127.0.0.1:3306/', '', 'development', false, 'dev@bastion:2200 password ', '']])
  expect(found.connections[0]!.profile.tls.mode).toBe('require')
})

it('reads pgAdmin and pg_service.conf', () => {
  expect(brief(readConnections('/x', JSON.stringify({ Servers: { 1: { Name: 'P', Group: 'Servers', Host: 'h', Port: 5432, MaintenanceDB: 'postgres', Username: 'u', ConnectionParameters: { sslmode: 'require' } } } })))).toEqual([['P', 'postgres', 'u@h:5432/postgres', '', 'development', false, '', '']])
  const found = readConnections('/x', '# mine\n[app]\nhost=h\nport=6000\ndbname=d\nuser=u\npassword=secret\nsslmode=verify-full\n\n[bare]\ndbname=e\n')!
  expect(brief(found)).toEqual([['app', 'postgres', 'u@h:6000/d', '', 'development', false, '', ''], ['bare', 'postgres', '@127.0.0.1:5432/e', '', 'development', false, '', '']])
  expect(JSON.stringify(found)).not.toContain('secret')
})

it('says so when a file is something else', () => {
  for (const text of ['', 'hello', '{}', '{"a":', '<html></html>', '[1, 2]', 'SELECT 1']) expect(readConnections('/x', text)).toBeNull()
  expect(() => readConnections('/x', '<project><data-source name="a">')).toThrow('damaged')
})

it('finds the files in their usual places', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bring-'))
  const put = async (path: string, text: string): Promise<void> => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), text) }
  try {
    await put('Library/DBeaverData/workspace6/General/.dbeaver/data-sources.json', DBEAVER)
    await put('Library/Application Support/JetBrains/DataGrip2026.2/projects/default/.idea/dataSources.xml', GRIP)
    await put('Library/Application Support/JetBrains/DataGrip2025.9/projects/default/.idea/dataSources.xml', GRIP)
    await put('.pg_service.conf', '[one]\nhost=h\n')
    await put('Library/Application Support/MySQL/Workbench/connections.xml', '<broken')
    // Scripts, consoles and scratches lie beside the connections.
    await put('Library/DBeaverData/workspace6/General/Scripts/Monthly/Sales by city.sql', '\uFEFFSELECT city, sum(total) FROM orders GROUP BY city\n')
    await put('Library/DBeaverData/workspace6/General/Scripts/empty.sql', '  \n')
    await put('Library/DBeaverData/workspace6/General/Scripts/notes.txt', 'not a query')
    await put('Library/DBeaverData/workspace6/General/Scripts/dump.sql', 'x'.repeat(200_001))
    await put('Library/Application Support/JetBrains/DataGrip2026.2/consoles/db/1f2e/console.sql', 'SELECT 1')
    await put('Library/Application Support/JetBrains/DataGrip2026.2/scratches/late orders.sql', 'SELECT 2')
    await put('Library/Application Support/MongoDB Compass/Connections/a.json', JSON.stringify({ _id: 'a', connectionInfo: { id: 'a', connectionOptions: { connectionString: 'mongodb+srv://asha:secret@cluster0.example.net/shop?retryWrites=true' }, favorite: { name: 'Atlas' } } }))
    await put('Library/Application Support/MongoDB Compass/Connections/b.json', JSON.stringify({ connectionInfo: { connectionOptions: { connectionString: 'mongodb://localhost:27017' } } }))
    const found = await findConnections(home, 'darwin')
    expect(found.map((f) => [f.from, f.connections.length, f.queries?.map((q) => q.name)])).toEqual([
      ['DBeaver', 3, ['Monthly / Sales by city']], ['DataGrip', 2, ['Console / db / 1f2e / console', 'Scratch / late orders']], ['MongoDB Compass', 2, undefined], ['PostgreSQL services', 1, undefined]])
    expect(found[0]!.queries![0]!.sql).toBe('SELECT city, sum(total) FROM orders GROUP BY city')
    const compass = found[2]!.connections.map((c) => c.profile)
    expect(compass.map((p) => [p.name, p.engine, p.host, p.user, p.database, p.srv])).toEqual([['Atlas', 'mongodb', 'cluster0.example.net', 'asha', 'shop', true], ['localhost', 'mongodb', 'localhost', '', '', undefined]])
    expect(JSON.stringify(found)).not.toContain('secret')
    expect(await findConnections(join(home, 'nobody'), 'linux')).toEqual([])
  } finally { await rm(home, { recursive: true, force: true }) }
})
