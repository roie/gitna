import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'

export const LOADING_INDICATOR_DELAY_MS = 200
export const LOADING_INDICATOR_MIN_DISPLAY_MS = 400
export const FOLDER_OPEN_LOADING_DELAY_MS = 800
export const FIRST_OPEN_LOADING_DELAY_MS = 1500
export const FolderOpenDeadline = createContext<number | undefined>(undefined)

export function useFolderOpenDeadline(initial: boolean): number | undefined {
  const deadline = useContext(FolderOpenDeadline)
  return initial ? deadline : undefined
}

export function useLoadingIndicator(pending: boolean, operation?: unknown, startedAt?: number, deadline?: number): boolean {
  const begin = () => {
    const start = startedAt ?? performance.now()
    const dueAt = deadline ?? start + LOADING_INDICATOR_DELAY_MS
    return { pending, operation, deadline, dueAt, visible: pending && performance.now() >= dueAt }
  }
  const [state, setState] = useState(begin)
  if (state.pending !== pending || state.deadline !== deadline || !Object.is(state.operation, operation)) setState(begin())

  useEffect(() => {
    if (!state.pending || state.visible) return
    const timer = window.setTimeout(() => {
      setState((current) => current === state ? { ...current, visible: true } : current)
    }, Math.max(0, state.dueAt - performance.now()))
    return () => window.clearTimeout(timer)
  }, [state])

  return pending && state.pending && Object.is(state.operation, operation) && state.visible
}

export function useLoadingIndicatorVisibility(
  pending: boolean,
  operation?: unknown,
  startedAt?: number,
  settled = false,
  deadline?: number,
): boolean {
  const due = useLoadingIndicator(pending && !settled, operation, startedAt, deadline)
  const [shown, setShown] = useState<{ operation: unknown; until: number } | null>(null)
  const current = shown != null && Object.is(shown.operation, operation) ? shown : null

  useLayoutEffect(() => {
    if (settled) {
      if (shown != null) setShown(null)
    } else if (due && current == null) {
      setShown({ operation, until: performance.now() + LOADING_INDICATOR_MIN_DISPLAY_MS })
    } else if (!due && current == null && shown != null) {
      setShown(null)
    }
  }, [settled, due, current, shown, operation])

  useEffect(() => {
    if (pending || current == null) return
    const timer = window.setTimeout(() => {
      setShown((previous) => previous === current ? null : previous)
    }, Math.max(0, current.until - performance.now()))
    return () => window.clearTimeout(timer)
  }, [pending, current])

  return !settled && (due || current != null)
}

export function Loading({
  pending = true,
  operation,
  startedAt,
  deadline,
  settled = false,
  label,
  className,
  children,
  fallback = null,
}: {
  pending?: boolean
  operation?: unknown
  startedAt?: number
  deadline?: number
  settled?: boolean
  label?: string
  className?: string
  children?: ReactNode
  fallback?: ReactNode
}) {
  if (!useLoadingIndicatorVisibility(pending, operation, startedAt, settled, deadline)) return <>{fallback}</>
  return label == null ? children : <p role="status" className={className}>{label}</p>
}
