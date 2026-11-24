import { formatExactTime, formatRelativeTime } from '../lib/time'

export function Time({
  dateTime,
  className,
  exactPrefix,
}: {
  dateTime: string
  className?: string
  exactPrefix?: string
}) {
  const age = formatRelativeTime(dateTime)
  if (age == null) return null
  const date = formatExactTime(dateTime)
  const exact = exactPrefix == null ? date : `${exactPrefix} ${date}`
  return (
    <time
      dateTime={dateTime}
      title={exact}
      aria-label={exactPrefix == null ? undefined : exact}
      className={className}
    >
      {age}
    </time>
  )
}
