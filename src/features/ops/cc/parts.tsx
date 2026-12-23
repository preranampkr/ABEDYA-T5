import type { ReactNode } from 'react'

/** Section heading with its index: "01 // INCIDENT REGISTER". */
export function SectionHead({ no, title, id, aside, children }: { no: string; title: string; id?: string; aside?: ReactNode; children?: ReactNode }) {
  return (
    <header className="cx-head">
      <h2 id={id}><span className="cx-no" aria-hidden="true">{no} //</span>{title}</h2>
      {children}
      {aside !== undefined && <span className="cx-head-aside">{aside}</span>}
    </header>
  )
}

/** The priority shape used everywhere: diamond critical, triangle high, ring medium, dot low. Shape carries meaning, not colour alone. */
export function PriorityMark({ priority, size = 14 }: { priority: string | null; size?: number }) {
  const cls = `cx-pmark is-${priority ?? 'none'}`
  return (
    <svg className={cls} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {priority === 'critical' ? <path d="M8 1.2 14.8 8 8 14.8 1.2 8Z" />
        : priority === 'high' ? <path d="M8 1.8 14.6 13.8H1.4Z" />
        : priority === 'medium' ? <circle cx="8" cy="8" r="5.2" />
        : priority === 'low' ? <circle cx="8" cy="8" r="3" />
        : <path d="M3 8h10" />}
    </svg>
  )
}

/** A compact state label. Tone carries meaning: bad red, wait orange, ok green, plain neutral. */
export function Mark({ tone = 'plain', children, title }: { tone?: 'bad' | 'wait' | 'ok' | 'plain' | 'solid'; children: ReactNode; title?: string }) {
  return <span className={`cx-mark is-${tone}`} title={title}>{children}</span>
}
