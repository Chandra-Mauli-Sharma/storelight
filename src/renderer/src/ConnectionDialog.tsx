import { BIGQUERY_HOST, isGoogle, USUAL_LIMIT_GB, writeBigqueryOptions, type BigqueryOptions } from '../../shared/bigquery'
import { FIRESTORE_HOST } from '../../shared/firestore'
import { isCosmos } from '../../shared/cosmos'
import { databricksHost, isDatabricks, writeDatabricksOptions } from '../../shared/databricks'
import { SPANNER_HOST, writeSpannerOptions, type SpannerOptions } from '../../shared/spanner'
import { MSSQL_SIGN_INS, mssqlSignIn, signsInElsewhere, writeMssqlOptions, type MssqlOptions, type MssqlSignIn } from '../../shared/mssql'
import { isSnowflake, snowflakeHost, writeSnowflakeOptions, type SnowflakeOptions } from '../../shared/snowflake'
import { regionOf, writeDynamoOptions, type DynamoOptions } from '../../shared/dynamo'
import { athenaHost, athenaOf, isAthena, writeAthena, type AthenaOptions } from '../../shared/athena'
import { motherDuckOf } from '../../shared/motherduck'
import { remoteName, remoteOf, serviceName } from '../../shared/remoteSqlite'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { FileKind } from '../../shared/api'
import { type BeforeCommand, isFile, isSql, isStateless, type ConnectionProfile, type Engine, type ProfileSummary, type ProxyConfig, type SecretName, type Secrets, type ServerInfo } from '../../shared/types'
import { parseConnectionUrl, PORTS } from '../../shared/url'
import { closeTabs, connect, forgetConnection } from './actions'
import { ask, Modal, withKeychain } from './dialogs'
import { api, errorInfo, SAVED_IN } from './request'
import { EngineLogo, Icon } from './icons'
import { attempt, getState, setState, toast } from './state'
import { teamApi } from './team'
import type { TeamConnection, TeamGrant } from '../../shared/team'

const blank = (): ConnectionProfile => ({
  id: crypto.randomUUID(), name: '', engine: 'mysql', host: '127.0.0.1', port: 3306, user: 'root', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
  ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 10_000, statementTimeoutMs: 0,
})

// Switching to a database file and back keeps the user that MySQL usually has.
const DEFAULT_USER: Record<Engine, string> = { mysql: 'root', postgres: 'postgres', mssql: 'sa', sqlite: 'root', mongodb: '', redis: '', clickhouse: 'default', duckdb: 'root', elastic: 'elastic', cassandra: 'cassandra', dynamo: '', oracle: 'system', bigquery: '', snowflake: '', trino: 'admin', influx: '', couch: 'admin', qdrant: '', kafka: '', neo4j: 'neo4j', firestore: '', spanner: '', redshift: 'awsuser', databricks: '', hana: 'SYSTEM', db2: 'db2inst1', cosmos: '' }
const NAMES: Record<Engine, string> = { mysql: 'MySQL or MariaDB', postgres: 'PostgreSQL', mssql: 'SQL Server', sqlite: 'SQLite', mongodb: 'MongoDB', redis: 'Redis', clickhouse: 'ClickHouse', duckdb: 'DuckDB', elastic: 'Elasticsearch', cassandra: 'Cassandra', dynamo: 'DynamoDB', oracle: 'Oracle', bigquery: 'BigQuery', snowflake: 'Snowflake', trino: 'Trino', influx: 'InfluxDB', couch: 'CouchDB', qdrant: 'Qdrant', kafka: 'Kafka', neo4j: 'Neo4j', firestore: 'Firestore', spanner: 'Spanner', redshift: 'Redshift', databricks: 'Databricks', hana: 'SAP HANA', db2: 'IBM Db2', cosmos: 'Azure Cosmos DB' }

const ENGINES: Engine[] = ['mysql', 'postgres', 'mssql', 'oracle', 'sqlite', 'duckdb', 'clickhouse', 'bigquery', 'snowflake', 'trino', 'spanner', 'redshift', 'databricks', 'hana', 'db2', 'mongodb', 'redis', 'elastic', 'cassandra', 'dynamo', 'cosmos', 'influx', 'couch', 'qdrant', 'kafka', 'neo4j', 'firestore']

const tileName = (e: Engine): string => (e === 'mysql' ? 'MySQL, MariaDB' : e === 'elastic' ? 'Elastic, OpenSearch' : e === 'cassandra' ? 'Cassandra, Scylla' : NAMES[e])
/** Services and databases that a person may look for by their own name. */
const ALSO: Partial<Record<Engine, string>> = {
  mysql: 'planetscale tidb aurora percona', postgres: 'postgresql supabase neon aurora timescale cockroachdb yugabyte alloydb', mssql: 'microsoft azure sql', sqlite: 'turso libsql cloudflare d1', duckdb: 'motherduck parquet csv',
  trino: 'presto starburst athena aws', bigquery: 'google', spanner: 'google', firestore: 'google firebase', redshift: 'amazon aws', dynamo: 'amazon aws', cosmos: 'microsoft azure', hana: 'sap', db2: 'ibm', redis: 'valkey', mongodb: 'atlas', cassandra: 'scylladb',
}

/** These are reached by a host and a port, never by the address of a page. */
const BY_PORT = new Set<Engine>(['mysql', 'postgres', 'mssql', 'oracle', 'redis', 'mongodb', 'cassandra', 'redshift', 'hana', 'db2'])
/** Takes apart what people paste as a host, such as localhost:5432 or http://localhost. */
const tidyHost = (p: ConnectionProfile): ConnectionProfile => {
  const [, host, port] = (BY_PORT.has(p.engine) && /^\s*(?:https?:\/\/)?([\w.-]+)(?:[:,](\d{1,5}))?\/?\s*$/i.exec(p.host)) || []
  return host ? { ...p, host, ...(port ? { port: Number(port) } : {}) } : p
}

/** For a connection of a whole team, which lives on its server. */
interface Shared { grants: TeamGrant[] | null; ai: boolean; done: (connection: TeamConnection) => void }

export function ConnectionDialog({ existing, copied, team, onClose }: { existing: ProfileSummary | null; copied?: ProfileSummary; team?: Shared; onClose: () => void }): ReactElement {
  const [p, setP] = useState<ConnectionProfile>(() => {
    if (copied) {
      // Passwords stay with the connection they were saved for.
      const { savedSecrets: _secrets, ...profile } = copied
      return { ...profile, id: crypto.randomUUID(), name: `${copied.name} copy` }
    }
    if (!existing) return blank()
    const { savedSecrets: _saved, ...profile } = existing
    return profile
  })
  const [secrets, setSecrets] = useState<Secrets>({})
  const [remember, setRemember] = useState(existing ? existing.savedSecrets.includes('password') : true)
  const [busy, setBusy] = useState<'test' | 'save' | null>(null)
  const [outcome, setOutcome] = useState<{ good: boolean; text: string } | null>(null)
  /** It is in the list already, although it did not open yet. */
  const [kept, setKept] = useState(false)
  const gone = useRef(false)
  useEffect(() => { gone.current = false; return () => { gone.current = true } }, [])
  const [visible, setVisible] = useState(false)
  const [url, setUrl] = useState('')
  const [choosing, setChoosing] = useState(false)
  const [kind, setKind] = useState('')
  const kinds = ENGINES.filter((e) => (!team || !isFile(e)) && `${tileName(e)} ${NAMES[e]} ${ALSO[e] ?? ''}`.toLowerCase().includes(kind.trim().toLowerCase()))
  const [urlNote, setUrlNote] = useState<{ good: boolean; text: string } | null>(null)

  const set = (change: Partial<ConnectionProfile>): void => { setP((v) => ({ ...v, ...change })); setOutcome(null) }
  const setSsh = (change: Partial<ConnectionProfile['ssh']>): void => set({
    ssh: {
      ...p.ssh, ...change,
      // A different server has a different identity.
      ...('host' in change || 'port' in change ? { trustedFingerprint: '' } : {}),
    },
  })
  const setTls = (change: Partial<ConnectionProfile['tls']>): void => set({ tls: { ...p.tls, ...change } })
  const onFile = isFile(p.engine)
  /** Where a SQLite or DuckDB database is: a file on this computer, or a service on the web. */
  const [lite, setLite] = useState<'file' | 'libsql' | 'd1' | 'motherduck'>(remoteOf(p.file)?.kind ?? (motherDuckOf(p.file) === null ? 'file' : 'motherduck'))
  const place = p.engine === 'sqlite' ? (lite === 'motherduck' ? 'file' : lite) : p.engine === 'duckdb' && lite === 'motherduck' ? lite : 'file'
  const [, d1Account = '', d1Database = ''] = /^d1:\/\/([^/?]*)\/?([^?]*)/i.exec(p.file ?? '') ?? []
  // Cloudflare shows both in the address of the page of a database, so that can be pasted too.
  const setD1 = (account: string, database: string): void => {
    const page = /dash\.cloudflare\.com\/([\da-f]{32})\/.*\/([\da-f-]{36})/i.exec(account) ?? /dash\.cloudflare\.com\/([\da-f]{32})\/.*\/([\da-f-]{36})/i.exec(database)
    const [a, b] = page ? [page[1]!, page[2]!] : [account.trim(), database.trim()]
    set({ file: a || b ? `d1://${a}/${b}${/\?.*$/.exec(p.file ?? '')?.[0] ?? ''}` : '' })
  }
  const mongo = p.engine === 'mongodb'
  const redis = p.engine === 'redis'
  const click = p.engine === 'clickhouse'
  const elastic = p.engine === 'elastic'
  const cassandra = p.engine === 'cassandra'
  const influx = p.engine === 'influx'
  const couch = p.engine === 'couch'
  const qdrant = p.engine === 'qdrant'
  const kafka = p.engine === 'kafka'
  const neo = p.engine === 'neo4j'
  const dynamo = p.engine === 'dynamo'
  const cosmos = p.engine === 'cosmos'
  const oracle = p.engine === 'oracle'
  const hana = p.engine === 'hana'
  const trino = p.engine === 'trino'
  /** Amazon Athena is a Trino that is asked through AWS. */
  const athena = athenaOf(p)
  const setAthena = (change: Partial<AthenaOptions>): void => {
    const now = { ...athena!, ...change }
    set({ options: writeAthena(now), ...(isAthena(p.host) ? { host: now.region ? athenaHost(now.region) : '' } : {}) })
  }
  const big = p.engine === 'bigquery'
  const fire = p.engine === 'firestore'
  const span = p.engine === 'spanner'
  /** Google's own address and certificate are known, so there is nothing to fill in for them. */
  const google = (big || fire || span) && isGoogle(p.host)
  const cloud = new URLSearchParams(big || fire || span ? p.options ?? '' : '')
  // What is typed stays as it is, because the setting is only checked when it is saved.
  const setCloud = (name: keyof BigqueryOptions | keyof SpannerOptions, value: string): void => set({ options: span ? writeSpannerOptions({ ...(Object.fromEntries(cloud) as SpannerOptions), [name]: value }) : writeBigqueryOptions({ ...(Object.fromEntries(cloud) as BigqueryOptions), [name]: value }) })
  const snow = p.engine === 'snowflake'
  const bricks = p.engine === 'databricks'
  const brick = new URLSearchParams(bricks ? p.options ?? '' : '')
  const setBrick = (name: 'warehouse' | 'schema', value: string): void => set({ options: writeDatabricksOptions({ ...Object.fromEntries(brick), [name]: value }) })
  /** Either of these has a known address and certificate. */
  const hosted = google || (athena !== null && isAthena(p.host)) || (snow && (!p.host.trim() || isSnowflake(snowflakeHost(p.host).host))) || (bricks && (!p.host.trim() || isDatabricks(databricksHost(p.host)))) || (cosmos && (!p.host.trim() || isCosmos(p.host)))
  const flake = new URLSearchParams(snow ? p.options ?? '' : '')
  const setFlake = (name: keyof SnowflakeOptions, value: string): void => set({ options: writeSnowflakeOptions({ ...(Object.fromEntries(flake) as SnowflakeOptions), [name]: value }) })
  const rds = p.engine === 'mysql' || p.engine === 'postgres'
  const setProxy = (change: Partial<ProxyConfig>): void => set({ proxy: { type: 'socks5', host: '', port: 1080, user: '', ...p.proxy, ...change } })
  const without = (name: 'proxy' | 'aws' | 'before'): void => { setP(({ [name]: _gone, ...rest }) => rest as ConnectionProfile); setOutcome(null) }
  const region = dynamo ? regionOf(p.host) : null
  const aws = new URLSearchParams(dynamo ? p.options ?? '' : '')
  const setHost = (host: string): void => {
    // AWS is always encrypted, and what runs on one's own computer is not.
    const mode = !dynamo || (region !== null) === (regionOf(host) !== null) ? p.tls.mode : region ? 'prefer' : 'verify'
    set({ host, tls: { ...p.tls, mode } })
  }
  const setAws = (change: DynamoOptions): void => set({ options: writeDynamoOptions({ profile: aws.get('profile') ?? '', region: aws.get('region') ?? '', ...change }) })
  const folders = [...new Set(getState().profiles.flatMap((x) => x.folder ?? []))]
  const ms = p.engine === 'mssql'
  const msOptions = Object.fromEntries(ms || cosmos ? new URLSearchParams(p.options ?? '') : []) as MssqlOptions
  const signin = mssqlSignIn(ms || cosmos ? p.options : '')
  const setMs = (change: MssqlOptions): void => set({ options: writeMssqlOptions({ ...msOptions, ...change }) })
  const setEngine = (engine: Engine): void => set({
    ...(engine !== p.engine && (remoteOf(p.file) || motherDuckOf(p.file) !== null) ? { file: '' } : {}),
    engine, port: p.port === PORTS[p.engine] ? PORTS[engine] : p.port, host: engine === 'bigquery' ? BIGQUERY_HOST : engine === 'firestore' ? FIRESTORE_HOST : engine === 'spanner' ? SPANNER_HOST : (engine === 'snowflake' && !snow) || (engine === 'databricks' && !bricks) || (engine === 'cosmos' && !cosmos) ? '' : (big || snow || bricks || cosmos || fire || span) && engine !== p.engine ? '127.0.0.1' : p.host || '127.0.0.1',
    ...(engine !== p.engine && (big || snow || bricks || cosmos || fire || span || engine === 'firestore' || engine === 'spanner' || isStateless(engine)) ? { options: '', database: '' } : engine !== p.engine && (ms || engine === 'mssql') ? { options: '' } : {}),
    user: p.user === DEFAULT_USER[p.engine] ? DEFAULT_USER[engine] : p.user,
  })
  /** Fills in the form from a URL. The URL itself is not kept, because it usually shows the password. */
  const fillFrom = (text: string): boolean => {
    const parsed = parseConnectionUrl(text)
    if (!parsed) return false
    const { engine, host, port, database, user, password, tls, file, srv = false, options = '' } = parsed
    if (file !== undefined) {
      set({ engine, file })
      const remote = engine === 'sqlite' ? remoteOf(file) : null
      setLite(remote?.kind ?? (engine === 'duckdb' && motherDuckOf(file) !== null ? 'motherduck' : 'file'))
      if (password !== undefined) setSecrets((s) => ({ ...s, password }))
      setUrl('')
      if (remote || (engine === 'duckdb' && motherDuckOf(file) !== null)) {
        setUrlNote({ good: true, text: `Filled in ${remote ? serviceName(remote) : 'MotherDuck'}${password === undefined ? '. Enter its token below.' : ', with its token.'}` })
        return true
      }
      setUrlNote({ good: true, text: `Filled in the ${NAMES[engine]} file ${file}` })
      return true
    }
    set({ engine, host, port, database, user: user ?? (engine === p.engine ? p.user : DEFAULT_USER[engine]), tls: { ...p.tls, ...tls }, srv, options })
    if (password !== undefined) setSecrets((s) => ({ ...s, password }))
    setUrl('')
    setUrlNote({ good: true, text: `Filled in ${athenaOf({ engine, options }) ? 'Amazon Athena' : NAMES[engine]} at ${host}${password === undefined ? (athenaOf({ engine, options }) || engine === 'dynamo' || engine === 'cosmos' || engine === 'firestore' || engine === 'spanner' ? '.' : '. The URL has no password.') : ', with its password.'}` })
    return true
  }
  const readUrl = (text: string): void => {
    if (!text.trim()) return setUrlNote(null)
    if (fillFrom(text)) return
    const [, host, port] = /^\s*([\w.-]+):(\d{1,5})\s*$/.exec(text) ?? []
    if (host) {
      const engine = ENGINES.find((e) => BY_PORT.has(e) && PORTS[e] === Number(port)) ?? (BY_PORT.has(p.engine) ? p.engine : 'mysql')
      set({ engine, host, port: Number(port), user: p.user === DEFAULT_USER[p.engine] ? DEFAULT_USER[engine] : p.user })
      setUrl('')
      return setUrlNote({ good: true, text: `Filled in ${NAMES[engine]} at ${host}. Enter the user and the password below.` })
    }
    setUrlNote({ good: false, text: 'Storelight cannot read this. A connection URL looks like postgres://user:password@host:5432/shop. Check it, or clear it and fill in the form.' })
  }
  const trinoKinds = <div className="row"><label className="field"><span>Where it is</span>
    <select value={athena ? 'athena' : 'server'} onChange={(e) => set(e.target.value === 'athena'
      ? { options: writeAthena({ region: '' }), host: '', port: 443, database: '', user: '', tls: { ...p.tls, mode: 'verify' }, ssh: { ...p.ssh, enabled: false } }
      : { options: '', host: '127.0.0.1', port: PORTS.trino, database: '', user: DEFAULT_USER.trino, tls: { ...p.tls, mode: 'prefer' } })}>
      <option value="server">A Trino server</option><option value="athena">Amazon Athena</option>
    </select></label></div>
  const saved = (name: SecretName): string => (existing?.savedSecrets.includes(name) ? 'Saved. Type to replace it' : '')

  const test = async (): Promise<void> => {
    setBusy('test')
    setOutcome(null)
    let profile = tidyHost(p)
    setP(profile)
    for (;;) {
      try {
        const answered = await withKeychain(() => (team ? teamApi.testTeamConnection : api.testProfile)(profile, secrets))
        if (!answered) break
        const info: ServerInfo = answered.value
        setOutcome({ good: true, text: isFile(profile.engine) && !info.service ? `The file opens with ${info.flavor} ${info.version}.` : `Connected to ${info.service ?? `${info.flavor} ${info.version}`.trim()}. ${info.encrypted ? 'The connection is encrypted.' : profile.ssh.enabled ? 'It is protected by the SSH tunnel.' : 'The connection is not encrypted.'}` })
        break
      } catch (error) {
        const info = errorInfo(error)
        const fingerprint = info.data?.['fingerprint']
        if (info.code === 'SSH_HOST_KEY_UNKNOWN' && fingerprint) {
          const yes = await ask({ title: 'Trust this SSH server?', confirm: 'Trust it', deliberate: true, body: <><p>Check that this fingerprint is the one you expect for <strong>{profile.ssh.host}</strong>.</p><code className="block">{fingerprint}</code></> })
          if (yes) {
            profile = { ...profile, ssh: { ...profile.ssh, trustedFingerprint: fingerprint } }
            setP(profile)
            continue
          }
          break
        }
        setOutcome({ good: false, text: info.message })
        break
      }
    }
    setBusy(null)
  }

  const save = async (): Promise<void> => {
    if (existing && getState().connected[existing.id]) {
      const tabs = getState().tabs.filter((t) => t.connectionId === existing.id && (t.type !== 'query' || getState().status[t.id]?.transaction))
      if (tabs.length && !(await closeTabs(tabs.map((t) => t.id)))) return
    }
    setBusy('save')
    try {
      if (team) {
        const me = getState().team!.me.id
        const saved = await teamApi.saveTeamConnection(p, secrets, team.grants ?? [{ person: me, access: 'write', approves: true, hidden: { tables: [], columns: [] } }], team.ai)
        forgetConnection(p.id)
        onClose()
        return team.done(saved)
      }
      const profile = tidyHost(p)
      setP(profile)
      const forget: SecretName[] = remember ? [] : ['password', 'sshPassword', 'sshPassphrase', 'proxyPassword']
      // With nothing typed, a new connection asks for its password when it opens.
      let keep = remember
      const unsaved = { label: 'Go on without saving it', run: async () => { keep = false; setRemember(false); return true } }
      if (!(await withKeychain(() => api.saveProfile(profile, keep ? secrets : {}, keep ? forget : ['password', 'sshPassword', 'sshPassphrase', 'proxyPassword']), unsaved))) return setBusy(null)
      forgetConnection(p.id)
      setState({ profiles: await api.listProfiles() })
      setKept(true)
      // The form stays until the database is open, so that a wrong password or port can be corrected here.
      const failed = (text: string): void => (gone.current ? toast(`${profile.name || profile.host}: ${text}`, 'bad') : setOutcome({ good: false, text }))
      if (await connect(p.id, keep ? {} : secrets, failed)) return onClose()
      setBusy(null)
    } catch (error) {
      setOutcome({ good: false, text: errorInfo(error).message })
      setBusy(null)
    }
  }

  // These keep no session, so there is nothing that a start could prepare.
  const startSql = isSql(p.engine) && !isStateless(p.engine) && (
    <label className="field"><span>Start-up SQL, run by every new session of this connection</span>
      <textarea className="mono" rows={2} spellCheck={false} value={p.startSql ?? ''} placeholder={p.engine === 'mysql' ? "SET time_zone = '+05:30';" : p.engine === 'postgres' ? 'SET search_path TO shop, public; SET ROLE reader;' : p.engine === 'oracle' ? 'ALTER SESSION SET CURRENT_SCHEMA = SHOP;' : hana ? 'SET SCHEMA SHOP;' : p.engine === 'db2' ? 'SET CURRENT SCHEMA SHOP;' : p.engine === 'sqlite' ? 'PRAGMA foreign_keys = ON;' : p.engine === 'mssql' ? 'SET LOCK_TIMEOUT 5000;' : ''} onChange={(e) => set({ startSql: e.target.value })} />
    </label>
  )
  const file = (label: string, value: string, kind: FileKind, change: (path: string) => void, more?: ReactElement): ReactElement => (
    <label className="field">
      <span>{label}{team && ', a path on the server'}</span>
      <span className="with-button">
        <input value={value} onChange={(e) => change(e.target.value)} />
        <button data-app-only type="button" onClick={() => void attempt(() => api.pickFile(kind)).then((path) => path && change(path))}>Choose</button>
        {more}
      </span>
    </label>
  )

  return (
    <Modal title={existing ? 'Edit connection' : 'New connection'} width={670} onClose={onClose} footer={
      <>
        <button onClick={() => void test()} disabled={busy !== null || urlNote?.good === false}>{busy === 'test' ? 'Testing' : 'Test'}</button>
        <span className="grow" />
        <button onClick={onClose}>{kept ? 'Close' : 'Cancel'}</button>
        <button className="primary" onClick={() => void save()} disabled={busy !== null || (onFile ? !p.file || (place === 'd1' && (!d1Account || !d1Database)) : !p.host || ((big || fire || span) && !cloud.get('project') && !cloud.get('key')) || (span && !cloud.get('instance'))) || urlNote?.good === false}>{team ? 'Save' : busy === 'save' ? 'Connecting' : 'Save and connect'}</button>
      </>
    }>
      <form className="connection-form" onSubmit={(e) => { e.preventDefault(); if (urlNote?.good !== false) void save() }}>
        <button type="submit" hidden />
        <label className="field url-field"><span>Paste a connection URL to fill in the form</span>
          <input className="mono" autoFocus={!existing && !copied} spellCheck={false} autoComplete="off" value={url} placeholder="mysql://user:password@host:3306/database" aria-invalid={urlNote?.good === false}
            onPaste={(e) => {
              if (e.currentTarget.selectionEnd! - e.currentTarget.selectionStart! < url.length) return // Pasting into the middle of what is there.
              e.preventDefault()
              const text = e.clipboardData.getData('text').trim()
              setUrl(text)
              readUrl(text)
            }}
            onChange={(e) => { setUrl(e.target.value); setUrlNote(null) }} onBlur={() => { if (url.trim()) readUrl(url) }}
            onKeyDown={(e) => { if (e.key === 'Enter' && url.trim()) { e.preventDefault(); readUrl(url) } }} />
          {urlNote && <span className={urlNote.good ? 'small good' : 'small bad'} role="status">{urlNote.text}</span>}
        </label>
        {existing && !choosing ? (
          <div className="engine-now"><EngineLogo engine={p.engine} size={22} /><strong>{NAMES[p.engine]}</strong><button type="button" className="link" onClick={() => setChoosing(true)}>Another kind of database</button></div>
        ) : <>
          <div className="engines-top"><h3>Kind of database</h3>
            <div className="search"><Icon name="search" size={14} /><input aria-label="Find a kind of database" placeholder="Find, such as Supabase" value={kind} onChange={(e) => setKind(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (kind.trim() && kinds[0]) setEngine(kinds[0]) } else if (e.key === 'Escape' && kind) { e.preventDefault(); e.stopPropagation(); setKind('') } }} /></div>
          </div>
          <div className="engines" role="radiogroup" aria-label="Database type">
            {kinds.map((e) => (
              <button key={e} type="button" role="radio" aria-checked={p.engine === e} onClick={() => setEngine(e)}><EngineLogo engine={e} size={22} /><span>{tileName(e)}</span></button>
            ))}
            {!kinds.length && <p className="muted">Nothing matches. Many databases speak the language of PostgreSQL or MySQL, so try one of those.</p>}
          </div>
        </>}
        <div className="row">
          <label className="field wide"><span>Name</span><input data-first={existing || copied ? '' : undefined} value={p.name} placeholder={place !== 'file' ? (remoteOf(p.file) ? remoteName(remoteOf(p.file)!) : motherDuckOf(p.file) ?? '') : onFile ? p.file?.split(/[\\/]/).at(-1) : big || fire ? cloud.get('project') || NAMES[p.engine] : snow ? snowflakeHost(p.host).host.split('.')[0] : bricks ? databricksHost(p.host).split('.')[0] : cosmos ? p.host.replace(/\.documents\.azure\..*$/, '') : athena ? `Athena${athena.region && `, ${athena.region}`}` : p.host} onChange={(e) => set({ name: e.target.value })} /></label>
          <label data-app-only className="field"><span>Folder</span><input value={p.folder ?? ''} placeholder="Optional" list="folders" onChange={(e) => set({ folder: e.target.value })} /></label>
          <datalist id="folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
          <label className="field"><span>Environment</span>
            <select value={p.environment} onChange={(e) => set({ environment: e.target.value as ConnectionProfile['environment'] })}>
              <option value="development">Development</option><option value="staging">Staging</option><option value="production">Production</option>
            </select>
          </label>
        </div>
        {onFile && (
          <>
            {p.engine === 'sqlite' && <div className="row">
              <label className="field"><span>Where it is</span><select value={lite} onChange={(e) => { setLite(e.target.value as typeof lite); set({ file: '' }) }}>
                <option value="file">A file on this computer</option><option value="libsql">Turso, or another libSQL server</option><option value="d1">Cloudflare D1</option>
              </select></label>
            </div>}
            {p.engine === 'duckdb' && <div className="row">
              <label className="field"><span>Where it is</span><select value={place} onChange={(e) => { setLite(e.target.value as typeof lite); set({ file: '' }) }}>
                <option value="file">A file on this computer</option><option value="motherduck">MotherDuck</option>
              </select></label>
              {place === 'motherduck' && <label className="field"><span>Database</span><input value={motherDuckOf(p.file) ?? ''} spellCheck={false} placeholder="my_db" onPaste={(e) => { if (fillFrom(e.clipboardData.getData('text'))) e.preventDefault() }} onChange={(e) => set({ file: e.target.value.trim() ? `md:${e.target.value}` : '' })} /></label>}
            </div>}
            {place === 'libsql' && <div className="row">
              <label className="field wide"><span>Address</span><input value={p.file ?? ''} spellCheck={false} placeholder="libsql://shop-me.turso.io" title="In Turso, open the database and copy its URL. A server of your own can be http://127.0.0.1:8080."
                onPaste={(e) => { if (fillFrom(e.clipboardData.getData('text'))) e.preventDefault() }} onChange={(e) => set({ file: e.target.value })}
                onBlur={() => { const typed = p.file?.trim(); if (typed && !typed.includes('://')) set({ file: `libsql://${typed}` }) }} /></label>
            </div>}
            {place === 'd1' && <div className="row">
              <label className="field"><span>Account ID</span><input className="mono" value={d1Account} spellCheck={false} onChange={(e) => setD1(e.target.value, d1Database)} /></label>
              <label className="field"><span>Database ID</span><input className="mono" value={d1Database} spellCheck={false} onChange={(e) => setD1(d1Account, e.target.value)} /></label>
            </div>}
            {place !== 'file' && <>
              <div className="row">
                <label className="field"><span>{place === 'd1' ? 'API token' : 'Token'}</span><span className="with-button">
                  <input type={visible ? 'text' : 'password'} value={secrets.password ?? ''} placeholder={saved('password') || (place !== 'libsql' ? '' : 'If the server asks for one')} onChange={(e) => setSecrets({ ...secrets, password: e.target.value })} />
                  {secrets.password && <button type="button" aria-pressed={visible} aria-label="Show what is typed" onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>}
                </span></label>
              </div>
              <p className="muted small">{place === 'motherduck' ? 'Make an access token at MotherDuck, under Settings, Access Tokens. The first time, DuckDB downloads its own part for MotherDuck. Queries run there, and count towards your plan.' : place === 'd1'
                ? 'Both IDs are in the address of the database’s page on the Cloudflare dashboard, which you can paste into either field. Make a token there under My Profile, API Tokens, with the permission D1 Edit. Cloudflare counts the rows that are read.'
                : 'Make a token on the page of the database in Turso, or with: turso db tokens create. Turso counts the rows that are read.'}</p>
              <label data-app-only className="check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Save token {SAVED_IN}</label>
            </>}
            {place === 'file' && <div className="row">
              {file('Database file', p.file ?? '', p.engine === 'duckdb' ? 'duckdb' : 'database', (path) => set({ file: path }), <button type="button" onClick={() => void attempt(() => api.pickFile(p.engine === 'duckdb' ? 'new-duckdb' : 'new-database')).then((path) => path && set({ file: path }))}>Create new</button>)}
            </div>}
            {place === 'file' && p.engine === 'sqlite' && <div className="row">
              <label className="field"><span>Password</span><span className="with-button">
                <input type={visible ? 'text' : 'password'} value={secrets.password ?? ''} placeholder={saved('password') || 'Only for an encrypted file, such as one of SQLCipher'} onChange={(e) => { const { password: _before, ...others } = secrets; setSecrets(e.target.value ? { ...others, password: e.target.value } : others) }} />
                {secrets.password && <button type="button" aria-pressed={visible} aria-label="Show what is typed" onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>}
              </span></label>
            </div>}
            {place === 'file' && p.engine === 'sqlite' && (secrets.password || saved('password')) && <label data-app-only className="check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Save password {SAVED_IN}</label>}
            <label className="check"><input type="checkbox" checked={p.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />Read-only, block every change</label>
            {place === 'file' && <details open={Boolean(existing?.startSql)}><summary>Start-up SQL</summary>{startSql}</details>}
          </>
        )}
        {!onFile && (<>
        {big || fire || span ? (<>
          <div className="row">
            <label className="field wide"><span>Project ID</span><input value={cloud.get('project') ?? ''} placeholder={cloud.get('key') ? 'From the key file' : 'my-shop-123456'} onPaste={(e) => { if (fillFrom(e.clipboardData.getData('text'))) e.preventDefault() }} onChange={(e) => setCloud('project', e.target.value)} /></label>
            {span && <label className="field"><span>Instance ID</span><input value={cloud.get('instance') ?? ''} onPaste={(e) => { if (fillFrom(e.clipboardData.getData('text'))) e.preventDefault() }} onChange={(e) => setCloud('instance', e.target.value)} /></label>}
            <label className="field"><span>{big ? 'Dataset' : 'Database'}</span><input value={p.database} placeholder={big || span ? 'Optional' : '(default)'} onChange={(e) => set({ database: e.target.value })} /></label>
          </div>
          <div className="row">{file('Key file of a service account', cloud.get('key') ?? '', 'key', (path) => setCloud('key', path))}</div>
          <p className="muted small">{cloud.get('key') ? 'The file stays where it is, and only its place is saved.' : google || big ? 'Without a key file, this uses the Google sign-in of this computer, which you make in a terminal with: gcloud auth application-default login' : 'The emulator needs no key file.'}</p>
          {big && <div className="row">
            <label className="field"><span>Most that a query may read, in GB</span><input inputMode="decimal" value={cloud.get('limit') ?? ''} placeholder={`${USUAL_LIMIT_GB}, or 0 for no limit`} title="Google charges by what a query reads. One that would read more than this is not run." onChange={(e) => setCloud('limit', e.target.value)} /></label>
            <label className="field"><span>Also show the projects</span><input value={cloud.get('also') ?? ''} placeholder="bigquery-public-data" title="Separate several with commas" onChange={(e) => setCloud('also', e.target.value)} /></label>
            <label className="field narrow"><span>Location</span><input value={cloud.get('location') ?? ''} placeholder="Automatic" title="Such as EU or asia-south1. Only needed when a query names no table." onChange={(e) => setCloud('location', e.target.value)} /></label>
          </div>}
          <div className="row"><div className="field checks"><label className="check"><input type="checkbox" checked={p.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />Read-only, block every change</label></div></div>
          <details open={!google}>
            <summary>Another server, for testing</summary>
            <div className="row">
              <label className="field wide"><span>Host</span><input value={p.host} onChange={(e) => set({ host: e.target.value })} /></label>
              <label className="field narrow"><span>Port</span><input type="number" min={1} max={65535} value={p.port} onChange={(e) => set({ port: e.target.valueAsNumber || 0 })} /></label>
            </div>
          </details>
        </>) : snow ? (<>
          <div className="row">
            <label className="field wide"><span>Account</span><input value={p.host} placeholder="myorg-myaccount, or the address of the web page" title="In Snowflake, open the menu at the bottom left, then Account, then View account details." onPaste={(e) => { if (fillFrom(e.clipboardData.getData('text'))) e.preventDefault() }} onChange={(e) => { if (!fillFrom(e.target.value)) set({ host: e.target.value }) }} /></label>
            <label className="field"><span>User</span><input value={p.user} placeholder={flake.get('key') ? '' : 'Not needed with an access token'} onChange={(e) => set({ user: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="field"><span>{flake.get('key') ? 'Passphrase of the key' : 'Access token'}</span><span className="with-button">
              <input type={visible ? 'text' : 'password'} value={secrets.password ?? ''} placeholder={p.before?.use === 'password' ? 'From the command before connecting' : saved('password') || (flake.get('key') ? 'If the key has one' : '')} onChange={(e) => setSecrets({ ...secrets, password: e.target.value })} />
              {secrets.password && <button type="button" aria-pressed={visible} aria-label="Show what is typed" onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>}
            </span></label>
            {file('Private key, in place of a token', flake.get('key') ?? '', 'key', (path) => setFlake('key', path))}
          </div>
          <p className="muted small">{flake.get('key') ? 'The file stays where it is, and only its place is saved.' : 'Make a programmatic access token in Snowflake, under Governance & security, Users & roles. The password of a user does not work here.'}</p>
          <div className="row">
            <label className="field"><span>Warehouse</span><input value={flake.get('warehouse') ?? ''} placeholder="The usual one of the user" title="What runs the queries. Snowflake charges for it while it runs. Browsing tables and their columns does not need it." onChange={(e) => setFlake('warehouse', e.target.value)} /></label>
            <label className="field"><span>Role</span><input value={flake.get('role') ?? ''} placeholder="The usual one of the user" onChange={(e) => setFlake('role', e.target.value)} /></label>
          </div>
          <div className="row">
            <label className="field"><span>Database</span><input value={p.database} placeholder="Optional" onChange={(e) => set({ database: e.target.value })} /></label>
            <label className="field"><span>Schema</span><input value={flake.get('schema') ?? ''} placeholder="PUBLIC" onChange={(e) => setFlake('schema', e.target.value)} /></label>
          </div>
          <div className="row">
            <div className="field checks"><label className="check"><input type="checkbox" checked={p.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />Read-only, block every change</label>
              <label data-app-only className="check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Save {flake.get('key') ? 'passphrase' : 'access token'} {SAVED_IN}</label></div>
            {!hosted && <label className="field narrow"><span>Port</span><input type="number" min={1} max={65535} value={p.port} onChange={(e) => set({ port: e.target.valueAsNumber || 0 })} /></label>}
          </div>
        </>) : cosmos ? (<>
          <div className="row">
            <label className="field wide"><span>Account</span><input value={p.host} spellCheck={false} placeholder="my-account.documents.azure.com" title="The address of the account, which the Azure portal shows as its URI. A whole connection string can be pasted here too." onPaste={(e) => { if (fillFrom(e.clipboardData.getData('text'))) e.preventDefault() }} onChange={(e) => { if (!fillFrom(e.target.value)) set({ host: e.target.value }) }} /></label>
            {!hosted && <label className="field narrow"><span>Port</span><input type="number" min={1} max={65535} value={p.port} onChange={(e) => set({ port: e.target.valueAsNumber || 0 })} /></label>}
          </div>
          <div className="row">
            <label className="field"><span>Sign in with</span><select value={signin} onChange={(e) => { setMs({ signin: e.target.value as MssqlSignIn }); set({ user: '' }) }}>
              {Object.entries(MSSQL_SIGN_INS).filter(([way]) => way !== 'windows' && (!team || !signsInElsewhere(way as MssqlSignIn))).map(([way, name]) => <option key={way} value={way}>{way === 'sql' ? 'Key of the account' : name}</option>)}
            </select></label>
            {signin !== 'sql' && <label className="field"><span>Directory (tenant)</span><input value={msOptions.tenant ?? ''} placeholder={signin === 'app' ? 'Its ID, or a domain such as shop.example' : 'Optional'} onChange={(e) => setMs({ tenant: e.target.value })} /></label>}
          </div>
          <div className="row">
            {(signin === 'app' || signin === 'browser') && <label className="field"><span>{signin === 'app' ? 'Application (client) ID' : 'Email'}</span><input value={p.user} placeholder={signin === 'app' ? '' : 'Optional'} onChange={(e) => set({ user: e.target.value })} /></label>}
            {!signsInElsewhere(signin) && <label className="field"><span>{signin === 'app' ? 'Secret' : 'Key'}</span><span className="with-button">
              <input type={visible ? 'text' : 'password'} value={secrets.password ?? ''} placeholder={p.before?.use === 'password' ? 'From the command before connecting' : saved('password') || (hosted ? 'Primary or read-only key' : 'Empty for the emulator')} onChange={(e) => setSecrets({ ...secrets, password: e.target.value })} />
              {secrets.password && <button type="button" aria-pressed={visible} aria-label="Show what is typed" onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>}
            </span></label>}
            <label className="field"><span>Database</span><input value={p.database} placeholder="Optional" onChange={(e) => set({ database: e.target.value })} /></label>
          </div>
          <div className="row">
            <div className="field checks"><label className="check"><input type="checkbox" checked={p.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />Read-only, block every change</label>
              {!signsInElsewhere(signin) && <label data-app-only className="check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Save {signin === 'app' ? 'secret' : 'key'} {SAVED_IN}</label>}</div>
          </div>
          {signin !== 'sql' && <p className="muted small">The account needs a role for the data, such as Cosmos DB Built-in Data Reader. The roles of the Azure portal alone do not give one.</p>}
        </>) : bricks ? (<>
          <div className="row">
            <label className="field wide"><span>Workspace</span><input value={p.host} spellCheck={false} placeholder="adb-1234567890123456.7.azuredatabricks.net" title="The address of the workspace in the browser" onPaste={(e) => { if (fillFrom(e.clipboardData.getData('text'))) e.preventDefault() }} onChange={(e) => { if (!fillFrom(e.target.value)) set({ host: e.target.value }) }} /></label>
            <label className="field"><span>HTTP path of the warehouse</span><input value={brick.get('warehouse') ?? ''} spellCheck={false} placeholder="/sql/1.0/warehouses/…" title="On the page of a SQL warehouse, under Connection details. The warehouse runs the queries, and is paid for while it runs. Browsing tables and their columns does not need it." onChange={(e) => setBrick('warehouse', e.target.value)} /></label>
          </div>
          <div className="row">
            <label className="field"><span>{p.user ? 'Secret' : 'Access token'}</span><span className="with-button">
              <input type={visible ? 'text' : 'password'} value={secrets.password ?? ''} placeholder={p.before?.use === 'password' ? 'From the command before connecting' : saved('password')} onChange={(e) => setSecrets({ ...secrets, password: e.target.value })} />
              {secrets.password && <button type="button" aria-pressed={visible} aria-label="Show what is typed" onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>}
            </span></label>
            <label className="field"><span>Client ID of a service principal</span><input value={p.user} spellCheck={false} placeholder="Not needed with an access token" onChange={(e) => set({ user: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="field"><span>Catalog</span><input value={p.database} placeholder="Optional" onChange={(e) => set({ database: e.target.value })} /></label>
            <label className="field"><span>Schema</span><input value={brick.get('schema') ?? ''} placeholder="default" onChange={(e) => setBrick('schema', e.target.value)} /></label>
          </div>
          <div className="row">
            <div className="field checks"><label className="check"><input type="checkbox" checked={p.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />Read-only, block every change</label>
              <label data-app-only className="check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Save {p.user ? 'secret' : 'access token'} {SAVED_IN}</label></div>
            {!hosted && <label className="field narrow"><span>Port</span><input type="number" min={1} max={65535} value={p.port} onChange={(e) => set({ port: e.target.valueAsNumber || 0 })} /></label>}
          </div>
        </>) : athena ? (<>
          {trinoKinds}
          <div className="row">
            <label className="field"><span>Region</span><input value={athena.region} spellCheck={false} placeholder="ap-south-1" onPaste={(e) => { if (fillFrom(e.clipboardData.getData('text'))) e.preventDefault() }} onChange={(e) => setAthena({ region: e.target.value })} /></label>
            <label className="field"><span>Workgroup</span><input value={athena.workgroup} spellCheck={false} placeholder="primary" onChange={(e) => setAthena({ workgroup: e.target.value })} /></label>
            <label className="field wide"><span>Place for results</span><input value={athena.output} spellCheck={false} placeholder="s3://my-bucket/results/, or that of the workgroup" title="Athena writes the result of each query there" onChange={(e) => setAthena({ output: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="field"><span>Access key ID</span><input value={p.user} spellCheck={false} placeholder="Empty to use an AWS profile" onChange={(e) => set({ user: e.target.value })} /></label>
            {p.user ? <label className="field"><span>Secret access key</span><span className="with-button">
              <input type={visible ? 'text' : 'password'} value={secrets.password ?? ''} placeholder={p.before?.use === 'password' ? 'From the command before connecting' : saved('password')} onChange={(e) => setSecrets({ ...secrets, password: e.target.value })} />
              {secrets.password && <button type="button" aria-pressed={visible} aria-label="Show what is typed" onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>}
            </span></label>
              : <label className="field"><span>AWS profile</span><input value={athena.profile} placeholder="default" title="The name of a profile of the AWS command line tool, also one that signs in through a browser" onChange={(e) => setAthena({ profile: e.target.value })} /></label>}
          </div>
          <div className="row">
            <label className="field"><span>Catalog</span><input value={p.database} placeholder="AwsDataCatalog" onChange={(e) => set({ database: e.target.value })} /></label>
            <label className="field"><span>Database</span><input value={athena.schema} placeholder="Optional" onChange={(e) => setAthena({ schema: e.target.value })} /></label>
          </div>
          <p className="muted small">Amazon charges for what a query reads from S3. Listing tables and their columns reads nothing, and opening a table runs a query.</p>
          <div className="row"><div className="field checks"><label className="check"><input type="checkbox" checked={p.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />Read-only, block every change</label>
            {p.user && <label data-app-only className="check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Save secret key {SAVED_IN}</label>}</div></div>
          <details open={!isAthena(p.host)}>
            <summary>Another server, for testing</summary>
            <div className="row">
              <label className="field wide"><span>Host</span><input value={p.host} onChange={(e) => set({ host: e.target.value })} /></label>
              <label className="field narrow"><span>Port</span><input type="number" min={1} max={65535} value={p.port} onChange={(e) => set({ port: e.target.valueAsNumber || 0 })} /></label>
            </div>
          </details>
        </>) : (<>
        {trino && trinoKinds}
        <div className="row">
          <label className="field wide"><span>{dynamo ? 'Region or host' : 'Host'}</span>
            <input value={msOptions.instance && !p.host.includes('\\') ? `${p.host}\\${msOptions.instance}` : p.host} placeholder={dynamo ? 'ap-south-1, or 127.0.0.1 for DynamoDB Local' : ''} title={ms ? 'For a named instance, write the name behind it, as in db\\SALES' : undefined} onPaste={(e) => { if (fillFrom(e.clipboardData.getData('text'))) e.preventDefault() }} onBlur={() => { const tidy = tidyHost(p); if (tidy.host !== p.host) set(tidy) }} onChange={(e) => { if (fillFrom(e.target.value)) return; setHost(e.target.value); if (msOptions.instance) setMs({ instance: '' }) }} />
          </label>
          {!region && <label className="field narrow"><span>Port</span><input type="number" min={1} max={65535} value={p.port} disabled={(mongo && p.srv === true) || (ms && (p.host.includes('\\') || msOptions.instance !== undefined))} title={ms ? 'Not needed for a named instance' : undefined} onChange={(e) => set({ port: e.target.valueAsNumber || 0 })} /></label>}
        </div>
        {ms && <div className="row">
          <label className="field"><span>Sign in with</span><select value={signin} onChange={(e) => { const way = e.target.value as MssqlSignIn; setMs({ signin: way }); set({ user: way === 'sql' ? DEFAULT_USER.mssql : '' }) }}>
            {Object.entries(MSSQL_SIGN_INS).filter(([way]) => !team || !signsInElsewhere(way as MssqlSignIn)).map(([way, name]) => <option key={way} value={way}>{name}</option>)}
          </select></label>
          {(signin === 'app' || signsInElsewhere(signin)) && <label className="field"><span>Directory (tenant)</span><input value={msOptions.tenant ?? ''} placeholder={signin === 'app' ? 'Its ID, or a domain such as shop.example' : 'Optional'} onChange={(e) => setMs({ tenant: e.target.value })} /></label>}
        </div>}
        <div className="row">
          {signin !== 'cli' && !qdrant && <label className="field"><span>{dynamo ? 'Access key ID' : signin === 'windows' ? 'Windows account' : signin === 'browser' ? 'Email' : signin === 'app' ? 'Application (client) ID' : 'User'}</span><input value={p.user} placeholder={dynamo ? (region ? 'Empty to use an AWS profile' : 'Any, or empty') : redis ? 'Usually empty' : kafka ? 'If the server has one' : influx || couch || neo ? 'Empty for a token' : elastic ? 'Empty for an API key' : trino ? 'Empty for an access token' : cassandra ? 'Empty if there are no users' : signin === 'windows' ? 'SHOP\\asha' : signin === 'browser' ? 'Optional' : ''} onChange={(e) => set({ user: e.target.value })} /></label>}
          {!p.aws && !signsInElsewhere(signin) && <label className="field"><span>{signin === 'app' ? 'Secret' : dynamo ? 'Secret access key' : (influx || couch || neo) && !p.user ? 'Token' : qdrant || (elastic && !p.user) ? 'API key' : trino && !p.user ? 'Access token' : 'Password'}</span><span className="with-button">
            <input type={visible ? 'text' : 'password'} value={secrets.password ?? ''} placeholder={p.before?.use === 'password' ? 'From the command before connecting' : saved('password') || (dynamo ? '' : redis || click || elastic || cassandra || trino || influx || couch || neo || qdrant || kafka ? 'If the server has one' : '')} onChange={(e) => setSecrets({ ...secrets, password: e.target.value })} />
            {secrets.password && <button type="button" aria-pressed={visible} aria-label="Show what is typed" onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>}
          </span></label>}
          {p.aws && <label className="field"><span>AWS profile</span><input value={p.aws.profile} placeholder="default" title="The name of a profile of the AWS command line tool, also one that signs in through a browser" onChange={(e) => set({ aws: { ...p.aws!, profile: e.target.value } })} /></label>}
          {p.aws && <label className="field narrow"><span>Region</span><input value={p.aws.region} placeholder="From the host" onChange={(e) => set({ aws: { ...p.aws!, region: e.target.value } })} /></label>}
        </div>
        <div className="row">
          {dynamo && region && <label className="field"><span>AWS profile</span><input value={p.user ? '' : aws.get('profile') ?? ''} disabled={p.user !== ''} placeholder={p.user ? 'Not used with a key' : 'default'} title="The name of a profile of the AWS command line tool, also one that signs in through a browser" onChange={(e) => setAws({ profile: e.target.value })} /></label>}
          {dynamo && !region && <label className="field"><span>Region it stands for</span><input value={aws.get('region') ?? ''} placeholder="us-east-1" onChange={(e) => setAws({ region: e.target.value })} /></label>}
          {!elastic && !dynamo && !couch && !qdrant && !kafka && <label className="field"><span>{influx ? 'Database or bucket' : cassandra ? 'Keyspace' : oracle ? 'Service name or SID' : trino ? 'Catalog' : 'Database'}</span><input value={p.database} placeholder={redis ? 'A number, 0 when empty' : p.engine === 'db2' ? 'SAMPLE' : oracle ? 'FREEPDB1' : hana ? 'Its name, when the port is that of the system database' : 'Optional'} onChange={(e) => set({ database: e.target.value })} /></label>}
          {couch && <label className="field"><span>Database</span><input value={new URLSearchParams(p.options ?? '').get('only') ?? ''} placeholder="Only if you are not an admin" onChange={(e) => set({ options: e.target.value ? new URLSearchParams({ only: e.target.value }).toString() : '' })} /></label>}
          {trino && <label className="field"><span>Schema</span><input value={new URLSearchParams(p.options ?? '').get('schema') ?? ''} placeholder="Optional" onChange={(e) => set({ options: e.target.value ? new URLSearchParams({ schema: e.target.value }).toString() : '' })} /></label>}
          <div className="field checks">
            {rds && <label className="check" title="For MySQL, MariaDB and PostgreSQL on Amazon RDS and Aurora, with IAM database authentication"><input type="checkbox" checked={p.aws !== undefined} onChange={(e) => (e.target.checked ? set({ aws: { profile: '', region: '' } }) : without('aws'))} />Sign in with AWS (IAM) instead of a password</label>}
            {!signsInElsewhere(signin) && <label data-app-only className="check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Save {signin === 'app' ? 'secret' : dynamo ? 'secret key' : qdrant ? 'key' : 'password'} {SAVED_IN}</label>}
            <label className="check"><input type="checkbox" checked={p.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />Read-only, block every change</label>
          </div>
        </div>
        {ms && signin !== 'sql' && <p className="muted small">{signin === 'windows' ? 'Type the password too. Storelight cannot use the account that you are signed in to Windows with by itself.' : signin === 'browser' ? 'Your browser opens when you connect. You stay signed in until you close Storelight.' : signin === 'cli' ? 'Uses the account that you chose in a terminal with: az login' : 'The application needs a user in the database.'}</p>}
        </>)}

        {mongo && (
          <div className="row">
            <label className="field wide"><span>Options</span><input className="mono" spellCheck={false} value={p.options ?? ''} placeholder="authSource=admin&replicaSet=rs0" onChange={(e) => set({ options: e.target.value })} /></label>
            <div className="field checks"><label className="check"><input type="checkbox" checked={p.srv === true} onChange={(e) => set({ srv: e.target.checked })} />Find the servers by DNS (mongodb+srv)</label></div>
          </div>
        )}

        {!hosted && <details open={p.ssh.enabled}>
          <summary>SSH tunnel</summary>
          <label className="check"><input type="checkbox" checked={p.ssh.enabled} onChange={(e) => setSsh({ enabled: e.target.checked })} />Connect through an SSH server</label>
          {p.ssh.enabled && (
            <>
              <div className="row">
                <label className="field wide"><span>SSH host</span><input value={p.ssh.host} onChange={(e) => setSsh({ host: e.target.value })} /></label>
                <label className="field narrow"><span>SSH port</span><input type="number" min={1} max={65535} value={p.ssh.port} onChange={(e) => setSsh({ port: e.target.valueAsNumber || 0 })} /></label>
              </div>
              <div className="row">
                <label className="field"><span>SSH user</span><input value={p.ssh.user} onChange={(e) => setSsh({ user: e.target.value })} /></label>
                <label className="field"><span>Sign in with</span>
                  <select value={p.ssh.auth} onChange={(e) => setSsh({ auth: e.target.value as ConnectionProfile['ssh']['auth'] })}>
                    <option value="key">Key file</option><option value="agent">SSH agent</option><option value="password">Password</option>
                  </select>
                </label>
              </div>
              {p.ssh.auth === 'key' && (
                <div className="row">
                  {file('Private key', p.ssh.keyPath, 'key', (keyPath) => setSsh({ keyPath }))}
                  <label className="field"><span>Key passphrase</span><input type="password" value={secrets.sshPassphrase ?? ''} placeholder={saved('sshPassphrase') || 'If the key has one'} onChange={(e) => setSecrets({ ...secrets, sshPassphrase: e.target.value })} /></label>
                </div>
              )}
              {p.ssh.auth === 'password' && (
                <div className="row"><label className="field"><span>SSH password</span><input type="password" value={secrets.sshPassword ?? ''} placeholder={saved('sshPassword')} onChange={(e) => setSecrets({ ...secrets, sshPassword: e.target.value })} /></label></div>
              )}
              {p.ssh.trustedFingerprint && <p className="muted small">Trusted identity {p.ssh.trustedFingerprint} <button type="button" className="link" onClick={() => setSsh({ trustedFingerprint: '' })}>Forget</button></p>}
            </>
          )}
        </details>}
        <details data-app-only open={existing?.before !== undefined}>
          <summary>Command before connecting</summary>
          <label className="field"><span>Runs on this computer, in your shell</span>
            <textarea className="mono" rows={2} spellCheck={false} value={p.before?.command ?? ''} placeholder={{ password: 'op read "op://Work/Shop/password"', once: 'wg-quick up office', beside: `ssh -N -L ${p.port}:db.internal:${p.port} bastion` }[p.before?.use ?? 'password']} onChange={(e) => (e.target.value ? set({ before: { use: p.before?.use ?? 'password', command: e.target.value } }) : without('before'))} />
          </label>
          <label className="field"><span>What it does</span>
            <select value={p.before?.use ?? 'password'} disabled={!p.before} onChange={(e) => p.before && set({ before: { ...p.before, use: e.target.value as BeforeCommand['use'] } })}>
              <option value="password">It writes the password, as 1Password and Vault do</option>
              <option value="once">It prepares something and ends, such as a VPN</option>
              <option value="beside">It goes on until you disconnect, such as a tunnel</option>
            </select>
          </label>
        </details>
        <details open={p.proxy !== undefined}>
          <summary>Proxy</summary>
          <label className="check"><input type="checkbox" checked={p.proxy !== undefined} onChange={(e) => (e.target.checked ? setProxy({}) : without('proxy'))} />Connect through a proxy{p.ssh.enabled ? ', which leads to the SSH server' : ''}</label>
          {p.proxy && (
            <>
              <div className="row">
                <label className="field narrow"><span>Kind</span>
                  <select value={p.proxy.type} onChange={(e) => { const type = e.target.value as ProxyConfig['type']; setProxy({ type, port: p.proxy!.port === 1080 && type === 'http' ? 8080 : p.proxy!.port === 8080 && type === 'socks5' ? 1080 : p.proxy!.port }) }}>
                    <option value="socks5">SOCKS5</option><option value="http">HTTP</option>
                  </select>
                </label>
                <label className="field wide"><span>Proxy host</span><input value={p.proxy.host} onChange={(e) => setProxy({ host: e.target.value })} /></label>
                <label className="field narrow"><span>Proxy port</span><input type="number" min={1} max={65535} value={p.proxy.port} onChange={(e) => setProxy({ port: e.target.valueAsNumber || 0 })} /></label>
              </div>
              <div className="row">
                <label className="field"><span>Proxy user</span><input value={p.proxy.user} placeholder="If it asks for one" onChange={(e) => setProxy({ user: e.target.value })} /></label>
                <label className="field"><span>Proxy password</span><input type="password" value={secrets.proxyPassword ?? ''} placeholder={saved('proxyPassword')} onChange={(e) => setSecrets({ ...secrets, proxyPassword: e.target.value })} /></label>
              </div>
            </>
          )}
        </details>
        <details open={(p.tls.mode === 'verify' && !region && !big && !snow && !bricks && !cosmos && !athena) || Boolean(existing?.startSql)}>
          <summary>{hosted ? 'Timeouts' : isSql(p.engine) && !isStateless(p.engine) ? 'Encryption, timeouts and start-up SQL' : 'Encryption and timeouts'}</summary>
          {!hosted && <label className="field"><span>Encryption (TLS)</span>
            <select value={p.tls.mode} onChange={(e) => setTls({ mode: e.target.value as ConnectionProfile['tls']['mode'] })}>
              <option value="prefer">Use it when the server supports it</option>
              <option value="require">Always encrypt</option>
              <option value="verify">Always encrypt, and check the server’s certificate</option>
              <option value="disable">Never encrypt</option>
            </select>
          </label>}
          {!hosted && p.tls.mode !== 'disable' && (
            <>
              {file('CA certificate', p.tls.caPath, 'certificate', (caPath) => setTls({ caPath }))}
              <div className="row">
                {file('Client certificate', p.tls.certPath, 'certificate', (certPath) => setTls({ certPath }))}
                {file('Client key', p.tls.keyPath, 'key', (keyPath) => setTls({ keyPath }))}
              </div>
            </>
          )}
          <div className="row">
            <label className="field"><span>Give up connecting after (seconds)</span><input type="number" min={1} max={120} value={p.connectTimeoutMs / 1000} onChange={(e) => set({ connectTimeoutMs: Math.round((e.target.valueAsNumber || 1) * 1000) })} /></label>
            <label className="field"><span>Stop statements after (seconds, 0 for never)</span><input type="number" min={0} value={p.statementTimeoutMs / 1000} onChange={(e) => set({ statementTimeoutMs: Math.round((e.target.valueAsNumber || 0) * 1000) })} /></label>
          </div>
          {startSql}
        </details>
        </>)}
        {outcome && <p className="outcome" data-good={outcome.good} role="status">{outcome.text}</p>}
      </form>
    </Modal>
  )
}
