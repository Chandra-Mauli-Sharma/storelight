import type { ReactElement } from 'react'
import {
  ChartBarIcon,
  MapPinIcon,
  BellIcon,
  BroadcastIcon,
  GitCommitIcon, StethoscopeIcon,
  FingerprintIcon,
  DotsThreeIcon,
  SquaresFourIcon,
  PushPinIcon,
  PencilSimpleIcon,
  CheckCircleIcon,
  WarningIcon,
  LightningIcon,
  CalendarDotsIcon,
  UsersIcon, UsersThreeIcon,
  GitDiffIcon,
  PulseIcon,
  ArrowDownIcon, ArrowSquareOutIcon, ArrowsClockwiseIcon, ArrowUpIcon, ArrowCounterClockwiseIcon, PlugsConnectedIcon, NotebookIcon, NotePencilIcon, CaretRightIcon, ClockCounterClockwiseIcon, AlarmIcon, CodeIcon, CopyIcon, DatabaseIcon, BookmarkSimpleIcon, ShareNetworkIcon, UploadSimpleIcon, DownloadSimpleIcon, EyeIcon, EyeSlashIcon,
  FolderSimpleIcon, FunctionIcon, GraphIcon, FunnelSimpleIcon, GearSixIcon, KeyIcon, LockSimpleIcon, MagnifyingGlassIcon, PauseIcon, PlayIcon, PlusIcon, SidebarSimpleIcon, SparkleIcon,
  StopIcon, ImageIcon, PuzzlePieceIcon, DeviceMobileIcon, TableIcon, TerminalWindowIcon, TrashIcon, XIcon, type Icon as Glyph, type IconWeight,
} from '@phosphor-icons/react'
import { siClickhouse, siGooglebigquery, siGooglecloudspanner, siDuckdb, siSnowflake, siTrino, siInfluxdb, siApachecouchdb, siQdrant, siNeo4j, siApachecassandra, siElasticsearch, siFirebase, siMariadb, siMongodb, siPostgresql, siRedis, siSqlite } from 'simple-icons'

// Things in a database are two-tone and coloured by kind. Actions are plain lines in the text colour.
const icons = {
  table: [TableIcon, 'duotone', '--kind-table'],
  view: [EyeIcon, 'duotone', '--kind-view'],
  routine: [FunctionIcon, 'bold', '--kind-routine'],
  event: [CalendarDotsIcon, 'duotone', '--kind-routine'],
  trigger: [LightningIcon, 'duotone', '--kind-routine'],
  folder: [FolderSimpleIcon, 'duotone'],
  database: [DatabaseIcon, 'duotone'],
  schema: [FolderSimpleIcon, 'duotone'],
  query: [TerminalWindowIcon, 'duotone', '--kind-query'],
  diagram: [GraphIcon, 'duotone', '--kind-view'],
  team: [UsersThreeIcon, 'duotone', '--kind-query'],
  users: [UsersIcon, 'duotone', '--kind-routine'],
  compare: [GitDiffIcon, 'duotone', '--kind-view'],
  activity: [PulseIcon, 'bold', '--kind-query'],
  live: [BroadcastIcon, 'bold', '--kind-query'],
  find: [MagnifyingGlassIcon, 'bold', '--kind-query'],
  chart: [ChartBarIcon, 'regular'],
  picture: [ImageIcon, 'regular'],
  map: [MapPinIcon, 'regular'],
  graph: [GraphIcon, 'regular'],
  hidden: [EyeSlashIcon, 'regular'],
  dashboard: [SquaresFourIcon, 'duotone', '--kind-query'],
  dashboards: [SquaresFourIcon, 'regular'],
  notebook: [NotebookIcon, 'duotone', '--kind-query'],
  notebooks: [NotebookIcon, 'regular'],
  schedule: [AlarmIcon, 'regular'],
  pause: [PauseIcon, 'regular'],
  run: [PlayIcon, 'regular'],
  open: [FolderSimpleIcon, 'regular'],
  snippet: [LightningIcon, 'regular'],
  describe: [NotePencilIcon, 'duotone', '--kind-query'],
  mcp: [PlugsConnectedIcon, 'duotone', '--accent'],
  phone: [DeviceMobileIcon, 'regular'],
  plugin: [PuzzlePieceIcon, 'regular'],
  migrations: [GitCommitIcon, 'duotone', '--kind-query'],
  checkup: [StethoscopeIcon, 'duotone', '--kind-query'],
  people: [FingerprintIcon, 'duotone', '--kind-query'],
  bell: [BellIcon, 'fill'],
  more: [DotsThreeIcon, 'bold'],
  key: [KeyIcon, 'fill', '--staging'],
  chevron: [CaretRightIcon, 'bold'],
  ascending: [ArrowUpIcon, 'bold'],
  descending: [ArrowDownIcon, 'bold'],
  follow: [ArrowSquareOutIcon, 'bold'],
  saved: [BookmarkSimpleIcon, 'regular'],
  share: [ShareNetworkIcon, 'regular'],
  upload: [UploadSimpleIcon, 'regular'],
  close: [XIcon, 'bold'],
  plus: [PlusIcon, 'bold'],
  play: [PlayIcon, 'fill'],
  stop: [StopIcon, 'fill'],
  lock: [LockSimpleIcon, 'fill'],
  undo: [ArrowCounterClockwiseIcon, 'regular'],
  refresh: [ArrowsClockwiseIcon, 'regular'],
  search: [MagnifyingGlassIcon, 'regular'],
  history: [ClockCounterClockwiseIcon, 'regular'],
  settings: [GearSixIcon, 'regular'],
  download: [DownloadSimpleIcon, 'regular'],
  filter: [FunnelSimpleIcon, 'regular'],
  trash: [TrashIcon, 'regular'],
  spark: [SparkleIcon, 'regular'],
  copy: [CopyIcon, 'regular'],
  code: [CodeIcon, 'regular'],
  panel: [SidebarSimpleIcon, 'regular'],
  sidebar: [SidebarSimpleIcon, 'regular'],
  edit: [PencilSimpleIcon, 'regular'],
  pin: [PushPinIcon, 'fill'],
  check: [CheckCircleIcon, 'fill'],
  warning: [WarningIcon, 'fill'],
} satisfies Record<string, [Glyph, IconWeight, string?]>
export type IconName = keyof typeof icons

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }): ReactElement {
  const [Shape, weight, colour]: [Glyph, IconWeight, string?] = icons[name]
  return <Shape size={size} weight={weight} className={className} style={colour ? { color: `var(${colour})` } : undefined} mirrored={name === 'panel'} data-icon={name} aria-hidden="true" />
}

// The MySQL logo from simple-icons without the word below the dolphin, which is unreadable at this size.
const dolphin = 'M16.405 5.501c-.115 0-.193.014-.274.033v.013h.014c.054.104.146.18.214.273.054.107.1.214.154.32l.014-.015c.094-.066.14-.172.14-.333-.04-.047-.046-.094-.08-.14-.04-.067-.126-.1-.18-.153zM23.224 11.311c-.535-.014-.95.04-1.297.188-.1.04-.26.04-.274.167.055.053.063.14.11.214.08.134.218.313.346.407.14.11.28.216.427.31.26.16.555.255.81.416.145.094.293.213.44.313.073.05.12.14.214.172v-.02c-.046-.06-.06-.147-.105-.214-.067-.067-.134-.127-.2-.193a3.223 3.223 0 00-.695-.675c-.214-.146-.682-.35-.77-.595l-.013-.014c.146-.013.32-.066.46-.106.227-.06.435-.047.67-.106.106-.027.213-.06.32-.094v-.06c-.12-.12-.21-.283-.334-.395a8.867 8.867 0 00-1.104-.823c-.21-.134-.476-.22-.697-.334-.08-.04-.214-.06-.26-.127-.12-.146-.19-.34-.275-.514a17.69 17.69 0 01-.547-1.163c-.12-.262-.193-.523-.34-.763-.69-1.137-1.437-1.826-2.586-2.5-.247-.14-.543-.2-.856-.274-.167-.008-.334-.02-.5-.027-.11-.047-.216-.174-.31-.235-.38-.24-1.364-.76-1.644-.072-.18.434.267.862.422 1.082.115.153.26.328.34.5.047.116.06.235.107.356.106.294.207.622.347.897.073.14.153.287.247.413.054.073.146.107.167.227-.094.136-.1.334-.154.5-.24.757-.146 1.693.194 2.25.107.166.362.534.703.393.3-.12.234-.5.32-.835.02-.08.007-.133.048-.187v.015c.094.188.188.367.274.555.206.328.566.668.867.895.16.12.287.328.487.402v-.02h-.015c-.043-.058-.1-.086-.154-.133a3.445 3.445 0 01-.35-.4 8.76 8.76 0 01-.747-1.218c-.11-.21-.202-.436-.29-.643-.04-.08-.04-.2-.107-.24-.1.146-.247.273-.32.453-.127.288-.14.642-.188 1.01-.027.007-.014 0-.027.014-.214-.052-.287-.274-.367-.46-.2-.475-.233-1.238-.06-1.785.047-.14.247-.582.167-.716-.042-.127-.174-.2-.247-.303a2.478 2.478 0 01-.24-.427c-.16-.374-.24-.788-.414-1.162-.08-.173-.22-.354-.334-.513-.127-.18-.267-.307-.368-.52-.033-.073-.08-.194-.027-.274.014-.054.042-.075.094-.09.088-.072.335.022.422.062.247.1.455.194.662.334.094.066.195.193.315.226h.14c.214.047.455.014.655.073.355.114.675.28.962.46a5.953 5.953 0 012.085 2.286c.08.154.115.295.188.455.14.33.313.663.455.982.14.315.275.636.476.897.1.14.502.213.682.286.133.06.34.115.46.188.23.14.454.3.67.454.11.076.443.243.463.378z'
const logos = {
  mysql: { path: dolphin, box: '13.6 3.2 11 11', outline: 0.35 },
  mariadb: { path: siMariadb.path, box: '0 0 24 24', outline: 0 },
  mongodb: { path: siMongodb.path, box: '0 0 24 24', outline: 0 },
  clickhouse: { path: siClickhouse.path, box: '0 0 24 24', outline: 0 },
  bigquery: { path: siGooglebigquery.path, box: '0 0 24 24', outline: 0 },
  spanner: { path: siGooglecloudspanner.path, box: '0 0 24 24', outline: 0 },
  neo4j: { path: siNeo4j.path, box: '0 0 24 24', outline: 0 },
  firestore: { path: siFirebase.path, box: '0 0 24 24', outline: 0 },
  qdrant: { path: siQdrant.path, box: '0 0 24 24', outline: 0 },
  couch: { path: siApachecouchdb.path, box: '0 0 24 24', outline: 0 },
  influx: { path: siInfluxdb.path, box: '0 0 24 24', outline: 0 },
  trino: { path: siTrino.path, box: '0 0 24 24', outline: 0 },
  snowflake: { path: siSnowflake.path, box: '0 0 24 24', outline: 0 },
  duckdb: { path: siDuckdb.path, box: '0 0 24 24', outline: 0 },
  cassandra: { path: siApachecassandra.path, box: '0 0 24 24', outline: 0 },
  // Not a logo, because Oracle does not allow its own to be used: a database with a ring.
  oracle: { path: 'M3 5.300C3 3.200 7 1.500 12 1.500s9 1.700 9 3.800v13.400c0 2.100-4 3.800-9 3.800s-9-1.700-9-3.800zM12 7.500a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM12 10.200a2.300 2.300 0 1 1 0 4.600 2.300 2.300 0 0 1 0-4.600z', box: '0 0 24 24', outline: 0 },
  // Not a logo, because AWS does not allow its own to be used: a database with a bolt.
  redshift: { path: 'M9.500 2h5v20h-5zM4 6.500h3.800v11H4zM16.200 6.500H20v11h-3.800z', box: '0 0 24 24', outline: 0 },
  dynamo: { path: 'M3 5.300C3 3.200 7 1.500 12 1.500s9 1.700 9 3.800v13.400c0 2.100-4 3.800-9 3.800s-9-1.700-9-3.800zM13.400 4.800l-6 8.400h3.800l-1 6 6.400-8.700h-4z', box: '0 0 24 24', outline: 0 },
  elastic: { path: siElasticsearch.path, box: '0 0 24 24', outline: 0 },
  redis: { path: siRedis.path, box: '0 0 24 24', outline: 0 },
  sqlite: { path: siSqlite.path, box: '0 0 24 24', outline: 0 },
  // Not a logo, because Microsoft does not allow its own to be used: a database with a server's rows.
  mssql: { path: 'M12 1.5c5 0 9 1.6 9 3.8S17 9 12 9 3 7.500 3 5.300 7 1.500 12 1.500zM3 8.300c1.600 1.700 5 2.700 9 2.700s7.400-1 9-2.700v4.200c0 2.100-4 3.800-9 3.800s-9-1.700-9-3.800zM3 15.500c1.600 1.700 5 2.700 9 2.700s7.400-1 9-2.700v3.300c0 2.100-4 3.700-9 3.700s-9-1.600-9-3.700z', box: '0 0 24 24', outline: 0 },
  postgres: { path: siPostgresql.path, box: '0 0 24 24', outline: 0 },
}

export function EngineLogo({ engine, size }: { engine: keyof typeof logos; size: number }): ReactElement {
  const { path, box, outline } = logos[engine]
  return <svg width={size} height={size} viewBox={box} fill="currentColor" stroke="currentColor" strokeWidth={outline} aria-hidden="true"><path d={path} /></svg>
}
