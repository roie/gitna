import type { ColorMode } from '@pierre/theming'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ActionGuardError,
  startupTraceEnabled,
  type GitnaRepository,
} from '../repository/repository'
import { FIRST_OPEN_LOADING_DELAY_MS } from '../components/ui/loading'
import { folderDisplayName, Opening } from './opening'
import { resolveFolderHref } from './navigation'

const switchStartupStorageKey = 'gitna:switch-start'

export function markDestinationStartup(): void {
  if (!startupTraceEnabled()) return
  const navigation = performance.getEntriesByType('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined
  if (navigation != null) {
    performance.mark('gitna:destination-response', { startTime: navigation.responseStart })
  }
  performance.mark('gitna:mount')
  let raw: string | null
  try {
    raw = sessionStorage.getItem(switchStartupStorageKey)
    sessionStorage.removeItem(switchStartupStorageKey)
  } catch {
    return
  }
  if (raw == null) return
  try {
    const marker = JSON.parse(raw) as { startedAt?: unknown; version?: unknown }
    if (
      marker.version === 1 &&
      typeof marker.startedAt === 'number' &&
      Date.now() - marker.startedAt >= 0 &&
      Date.now() - marker.startedAt < 5 * 60_000
    ) {
      performance.mark('gitna:switch-destination', {
        detail: { elapsedMs: Date.now() - marker.startedAt },
      })
    }
  } catch {
    // A malformed local marker is ignored and removed above.
  }
}

function renderFolderLoadingDocument(
  newTab: Window,
  path: string,
  colorMode: ColorMode,
  deadline: number,
) {
  const document = newTab.document
  document.documentElement.lang = 'en'
  document.documentElement.dataset.colorMode = colorMode
  const dark =
    colorMode === 'dark' ||
    (colorMode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const filename = dark ? 'gitna-logo-dark.png' : 'gitna-logo-light.png'
  const source = Array.from(window.document.images).find((image) =>
    image.src.endsWith(`/${filename}`),
  )
  const canvas = window.document.createElement('canvas')
  let logoURL = new URL(filename, window.location.href).href
  if (source?.complete && source.naturalWidth > 0) {
    canvas.width = source.naturalWidth
    canvas.height = source.naturalHeight
    canvas.getContext('2d')?.drawImage(source, 0, 0)
    logoURL = canvas.toDataURL()
  }
  const theme = window.getComputedStyle(window.document.documentElement)
  const token = (name: string, fallback: string) => theme.getPropertyValue(name).trim() || fallback
  const style = document.createElement('style')
  style.textContent = `
    :root { color-scheme: ${dark ? 'dark' : 'light'}; background: ${token('--background', 'Canvas')}; color: ${token('--foreground', 'CanvasText')}; font: 1rem system-ui; }
    main { min-height: 100vh; display: grid; place-items: center; text-align: center; }
    body { margin: 0; }
    main > div > div { display: flex; justify-content: center; align-items: center; gap: .625rem; font-weight: 600; }
    h1 { max-width: min(28rem, calc(100vw - 3rem)); margin: 1.25rem 0 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 1.125rem; }
    p { margin: .375rem 0 0; color: ${token('--muted-foreground', 'GrayText')}; font-size: .875rem; }
    main > div > span { display: block; width: 14px; height: 14px; margin: 1.25rem auto 0; border: 2px solid ${token('--border', 'GrayText')}; border-top-color: currentColor; border-radius: 50%; }
    @media (prefers-reduced-motion: no-preference) { main > div > span { animation: spin .8s linear infinite; } }
    @keyframes spin { to { transform: rotate(360deg); } }
  `
  document.head.replaceChildren(style)
  document.title = `Opening ${folderDisplayName(path)} - Gitna`
  const host = document.createElement('div')
  document.body.replaceChildren(host)
  const root = createRoot(host)
  root.render(createElement(Opening, { path, deadline, logoURL }))
  newTab.addEventListener('pagehide', () => root.unmount(), { once: true })
}

export interface FolderSwitchOperation {
  controller: AbortController
  id: number
  previousFocus: HTMLElement | null
}

export function useFolderSwitch({
  allowFolderNavigationRef,
  operationRef: folderSwitchOperationRef,
  closeHome,
  colorMode,
  getUnsavedCount,
  folderURL,
  onFolderNavigate,
  repository,
  setHomeOpen,
  setHomeSwitchError,
  setReviewActionError,
}: {
  allowFolderNavigationRef: RefObject<boolean>
  operationRef: RefObject<FolderSwitchOperation | null>
  closeHome: () => void
  colorMode: ColorMode
  getUnsavedCount: () => number
  folderURL: string
  onFolderNavigate?: (href: string, folderPath: string, signal?: AbortSignal) => Promise<void>
  repository: GitnaRepository
  setHomeOpen: (open: boolean) => void
  setHomeSwitchError: (error: string | null) => void
  setReviewActionError: (error: string | null) => void
}) {
  const [pendingFolderSwitch, setPendingFolderSwitch] = useState<{
    focusTarget: HTMLElement | null
    path: string
    returnHome: boolean
  } | null>(null)
  const [switchingPath, setSwitchingPath] = useState<string | null>(null)
  const validatingFolder = switchingPath != null
  const cancelFolderSwitch = useCallback(() => {
    const operation = folderSwitchOperationRef.current
    if (operation == null) return
    folderSwitchOperationRef.current = null
    operation.controller.abort()
    allowFolderNavigationRef.current = false
    repository.validatingFolder = false
    setSwitchingPath(null)
  }, [allowFolderNavigationRef, folderSwitchOperationRef, repository])
  const nextFolderSwitchIDRef = useRef(0)
  const folderSwitchRestoreFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (validatingFolder) {
      folderSwitchRestoreFocusRef.current = null
      return
    }
    const target = folderSwitchRestoreFocusRef.current
    if (target == null) return
    // Restore only after React has removed inertness from the old workbench.
    const frame = requestAnimationFrame(() => {
      folderSwitchRestoreFocusRef.current = null
      target.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [validatingFolder])
  const performFolderSwitch = useCallback(
    async (path: string, returnHome: boolean, restoreFocus?: HTMLElement | null) => {
      const reason = repository.getActionDisabledReason('open-folder')
      if (reason != null) {
        if (returnHome) setHomeSwitchError(reason)
        else setReviewActionError(reason)
        return
      }
      if (returnHome) setHomeSwitchError(null)
      const previousOperation = folderSwitchOperationRef.current
      previousOperation?.controller.abort()
      const id = ++nextFolderSwitchIDRef.current
      const controller = new AbortController()
      const previousFocus =
        restoreFocus ??
        previousOperation?.previousFocus ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null)
      folderSwitchOperationRef.current = { controller, id, previousFocus }
      repository.validatingFolder = true
      setSwitchingPath(path)
      const traceStartup = startupTraceEnabled()
      if (traceStartup) {
        try {
          sessionStorage.setItem(
            switchStartupStorageKey,
            JSON.stringify({ version: 1, startedAt: Date.now() }),
          )
        } catch {
          // Startup diagnostics are optional and never block navigation.
        }
      }

      try {
        const result = await repository.openFolder(path, controller.signal)
        if (folderSwitchOperationRef.current?.id !== id) return
        const target = resolveFolderHref(result.href, folderURL)
        if (target.origin !== window.location.origin) {
          throw new Error('folder route must remain on the current Gitna origin')
        }
        if (traceStartup) target.searchParams.set('trace-startup', '1')
        if (
          onFolderNavigate != null &&
          target.pathname === window.location.pathname &&
          target.search === window.location.search
        ) {
          folderSwitchOperationRef.current = null
          folderSwitchRestoreFocusRef.current = previousFocus
          repository.validatingFolder = false
          setSwitchingPath(null)
          setHomeOpen(false)
          try {
            sessionStorage.removeItem(switchStartupStorageKey)
          } catch {
            // Startup diagnostics are optional and never block recovery.
          }
          return
        }
        allowFolderNavigationRef.current = true
        if (onFolderNavigate == null) window.location.assign(target.href)
        else await onFolderNavigate(target.href, result.root, controller.signal)
      } catch (error) {
        if (folderSwitchOperationRef.current?.id !== id) return
        allowFolderNavigationRef.current = false
        folderSwitchOperationRef.current = null
        folderSwitchRestoreFocusRef.current = previousFocus
        repository.validatingFolder = false
        setSwitchingPath(null)
        if (traceStartup) {
          try {
            sessionStorage.removeItem(switchStartupStorageKey)
          } catch {
            // Startup diagnostics are optional and never block recovery.
          }
        }
        const detail = error instanceof Error ? error.message : String(error)
        const message = `Could not open ${folderDisplayName(path)}: ${detail}`
        if (!returnHome) {
          setReviewActionError(message)
          throw new Error(message, { cause: error })
        }
        setHomeSwitchError(message)
      }
    },
    [
      allowFolderNavigationRef,
      folderSwitchOperationRef,
      folderURL,
      repository,
      onFolderNavigate,
      setHomeOpen,
      setHomeSwitchError,
      setReviewActionError,
    ],
  )
  const openFolderInNewTab = useCallback(
    (path: string): Promise<void> => {
      const reason = repository.getActionDisabledReason('open-folder')
      if (reason != null) return Promise.reject(new ActionGuardError(reason))
      const deadline = performance.now() + FIRST_OPEN_LOADING_DELAY_MS
      const newTab = window.open()
      if (newTab == null) {
        return Promise.reject(new Error('Allow pop-ups to open this folder in a new tab.'))
      }
      renderFolderLoadingDocument(newTab, path, colorMode, deadline)
      return repository
        .openFolder(path)
        .then((result) => {
          const target = resolveFolderHref(result.href, folderURL)
          if (target.origin !== window.location.origin) {
            throw new Error('folder route must remain on the current Gitna origin')
          }
          if (newTab.closed) return
          try {
            newTab.sessionStorage.setItem(
              'gitna:folder-open-deadline',
              String(performance.timeOrigin + deadline),
            )
          } catch {
            // Storage can be blocked by browser privacy settings (https://html.spec.whatwg.org/multipage/webstorage.html#dom-sessionstorage).
          }
          newTab.location.replace(target.href)
        })
        .catch((error: unknown) => {
          if (!newTab.closed) newTab.close()
          throw error
        })
    },
    [colorMode, folderURL, repository],
  )
  const requestFolderSwitch = useCallback(
    async (path: string, returnHome: boolean) => {
      const reason = repository.getActionDisabledReason('open-folder')
      if (reason != null) {
        if (returnHome) setHomeSwitchError(reason)
        else setReviewActionError(reason)
        return
      }
      if (path === repository.snapshot?.root) {
        cancelFolderSwitch()
        if (returnHome) closeHome()
        return
      }
      if (getUnsavedCount() > 0) {
        cancelFolderSwitch()
        setPendingFolderSwitch({
          focusTarget:
            document.activeElement instanceof HTMLElement ? document.activeElement : null,
          path,
          returnHome,
        })
        return
      }
      await performFolderSwitch(path, returnHome)
    },
    [
      cancelFolderSwitch,
      closeHome,
      getUnsavedCount,
      performFolderSwitch,
      repository,
      setHomeSwitchError,
      setReviewActionError,
    ],
  )

  return {
    cancelFolderSwitch,
    switchingPath,
    validatingFolder,
    openFolderInNewTab,
    pendingFolderSwitch,
    performFolderSwitch,
    requestFolderSwitch,
    setPendingFolderSwitch,
  }
}
