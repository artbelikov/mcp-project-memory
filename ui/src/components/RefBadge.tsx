import { Badge } from '@mantine/core'
import type { ReactNode } from 'react'
import { Link } from '../app/router'

export function RefBadge({
  children,
  href,
  title,
}: {
  children: ReactNode
  href?: string
  title?: string
}) {
  const badge = (
    <Badge
      variant="outline"
      size="sm"
      radius="sm"
      title={title}
      styles={{ label: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
    >
      {children}
    </Badge>
  )
  if (href === undefined) return badge
  return (
    <Link to={href} style={{ textDecoration: 'none', display: 'inline-flex' }}>
      {badge}
    </Link>
  )
}
