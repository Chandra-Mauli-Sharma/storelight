import type { ReactElement } from 'react'

const paths = {
  chevron: <path d="m6 4 4 4-4 4" />,
  table: <path d="M2.5 3.5h11v9h-11zM2.5 6.5h11M6.5 6.5v6" />,
  view: <><path d="M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="1.8" /></>,
  routine: <path d="M10.5 3c-2 0-2.3 1-2.6 3L7 11c-.3 1.6-.8 2.300-2.500 2.300M5 7h5.500" />,
  database: <><ellipse cx="8" cy="4" rx="5" ry="2" /><path d="M3 4v8c0 1.100 2.200 2 5 2s5-.9 5-2V4M3 8c0 1.100 2.200 2 5 2s5-.9 5-2" /></>,
  schema: <path d="M2.500 4.500h4l1 1.500h6v6.500h-11z" />,
  plus: <path d="M8 3v10M3 8h10" />,
  close: <path d="m4.500 4.500 7 7M11.500 4.500l-7 7" />,
  play: <path d="M5 3.200 12.500 8 5 12.800z" fill="currentColor" />,
  stop: <rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" />,
  refresh: <path d="M13 8a5 5 0 1 1-1.500-3.550M13 2.500v3h-3" />,
  search: <><circle cx="7" cy="7" r="4" /><path d="m10 10 3.500 3.500" /></>,
  history: <><circle cx="8" cy="8" r="5.500" /><path d="M8 5v3l2 1.500" /></>,
  settings: <><path d="M2.500 5h6M11.500 5h2M2.500 11h2M7.500 11h6" /><circle cx="10" cy="5" r="1.500" /><circle cx="6" cy="11" r="1.500" /></>,
  more: <><circle cx="4" cy="8" r=".8" fill="currentColor" /><circle cx="8" cy="8" r=".8" fill="currentColor" /><circle cx="12" cy="8" r=".8" fill="currentColor" /></>,
  lock: <><rect x="3.500" y="7" width="9" height="6" rx="1" /><path d="M5.500 7V5a2.500 2.500 0 0 1 5 0v2" /></>,
  download: <path d="M8 2.500v7.500M5 7.500l3 3 3-3M3 13h10" />,
  filter: <path d="M2.500 3.500h11L9.500 8.500v4l-3-1.500V8.500z" />,
  trash: <path d="M3 4.500h10M6 4.500v-1.500h4v1.500M4.500 4.500l.5 8.500h6l.5-8.500" />,
  key: <><circle cx="5.500" cy="10.500" r="2.500" /><path d="m7.300 8.700 5.200-5.200M10.500 5.500l1.800 1.800" /></>,
  spark: <path d="M7 2.500 8.300 6.200 12 7.500 8.300 8.800 7 12.500 5.700 8.800 2 7.500 5.700 6.200zM12.500 10.500v3M11 12h3" />,
  copy: <><rect x="5.500" y="5.500" width="8" height="8" rx="1.500" /><path d="M10.500 5.500V4A1.500 1.500 0 0 0 9 2.500H4A1.500 1.500 0 0 0 2.500 4v5A1.500 1.500 0 0 0 4 10.500h1.500" /></>,
  code: <path d="m5.500 4.500-3.500 3.500 3.500 3.500M10.500 4.500l3.500 3.500-3.500 3.500" />,
  panel: <path d="M2.500 3.500h11v9h-11zM10 3.500v9" />,
}
export type IconName = keyof typeof paths

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }): ReactElement {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  )
}
