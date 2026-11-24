import { expect, it } from 'vite-plus/test'

import { formatRelativeTime } from './time'

const now = Date.UTC(2026, 7, 29, 12)
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

it.each([
  [0, 'now'],
  [minute - 1, 'now'],
  [minute, '1 minute ago'],
  [5 * minute, '5 minutes ago'],
  [hour, '1 hour ago'],
  [3 * hour, '3 hours ago'],
  [day, '1 day ago'],
  [3 * day, '3 days ago'],
  [7 * day, '7 days ago'],
  [30 * day, '1 month ago'],
  [60 * day, '2 months ago'],
  [365 * day, '1 year ago'],
  [730 * day, '2 years ago'],
  [-90 * day, 'in 3 months'],
])('formats a timestamp %i milliseconds ago as %s', (elapsed, expected) => {
  expect(formatRelativeTime(new Date(now - elapsed).toISOString(), now)).toBe(expected)
})

it('rejects an invalid timestamp', () => {
  expect(formatRelativeTime('not-a-date', now)).toBeNull()
})
