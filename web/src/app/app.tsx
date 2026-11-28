import { useCallback, useEffect, useRef, useState } from 'react'
import { Theme } from '../lib/theme/theme-root'
import { createFolderRepository, RepositoryProvider } from '../repository/repository-provider'
import { isHomePath } from './navigation'
import { ScrollbarGutterVariables } from './scrollbar-gutter'
import { WorkerPoolContext } from './worker-pool'

type ReviewUI = typeof import('./workbench').Workbench

const FIRST_READ_WAIT_MS = 150

function firstReadOrDeadline(first: Promise<void>, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, FIRST_READ_WAIT_MS)
    signal?.addEventListener('abort', finish)
    void first.then(finish, finish)
  })
}

type Destination = {
  folderURL: string
  openedAt?: number
  firstOpen?: boolean
  folderPath?: string
  prepared?: ReturnType<typeof createFolderRepository>
  disconnect?: () => void
}

export function App({
  Workbench,
  initialDestination,
}: {
  Workbench: ReviewUI
  initialDestination: Destination
}) {
  const [searchRequest, setSearchRequest] = useState(0)
  const [{ folderURL, folderPath, openedAt, firstOpen, prepared, disconnect }, setDestination] =
    useState<Destination>(initialDestination)
  const [homeOpen, setHomeOpen] = useState(isHomePath(window.location.pathname))
  const activeFolderURL = useRef(folderURL)
  const [focusFolderOnReady, setFocusFolderOnReady] = useState(false)
  const cancelFolderSwitch = useRef<(() => void) | null>(null)
  const registerFolderSwitchCancellation = useCallback((cancel: (() => void) | null) => {
    cancelFolderSwitch.current = cancel
  }, [])
  const navigationGuard = useRef<(() => boolean) | null>(null)
  const historyIndex = useRef<number>(window.history.state?.gitnaFolderIndex ?? 0)
  const historyHref = useRef(window.location.href)
  const restoringHistory = useRef(false)
  const registerNavigationGuard = useCallback((guard: (() => boolean) | null) => {
    navigationGuard.current = guard
  }, [])
  const navigateFolder = useCallback(
    async (href: string, folderPath: string, signal?: AbortSignal) => {
      const target = new URL(href, window.location.href)
      target.hash = ''
      if (target.origin !== window.location.origin) throw new Error('Invalid folder origin')
      if (signal?.aborted) return
      const openedAt = performance.now()
      const prepared = createFolderRepository(target.href)
      prepared.serverReachable = true
      await firstReadOrDeadline(prepared.refreshCurrentFolder(), signal)
      if (signal?.aborted) return
      window.history.pushState(
        {
          gitnaFolderIndex: ++historyIndex.current,
          gitnaFolderURL: target.href,
          gitnaFolderPath: folderPath,
        },
        '',
        target.href,
      )
      historyHref.current = target.href
      activeFolderURL.current = target.href
      setHomeOpen(false)
      setFocusFolderOnReady(true)
      setSearchRequest(0)
      setDestination({ folderURL: target.href, folderPath, openedAt, prepared })
    },
    [],
  )

  const navigateHome = useCallback((open: boolean) => {
    cancelFolderSwitch.current?.()
    const target = open
      ? new URL(
          isHomePath(new URL(activeFolderURL.current).pathname) ? './' : '../',
          activeFolderURL.current,
        ).href
      : activeFolderURL.current
    if (target === window.location.href) return
    window.history.pushState(
      {
        ...window.history.state,
        gitnaFolderIndex: ++historyIndex.current,
        gitnaFolderURL: activeFolderURL.current,
      },
      '',
      target,
    )
    historyHref.current = target
    setHomeOpen(open)
  }, [])

  useEffect(() => {
    window.history.replaceState(
      {
        ...window.history.state,
        gitnaFolderIndex: historyIndex.current,
        gitnaFolderURL: activeFolderURL.current,
      },
      '',
    )
    const onPopState = (event: PopStateEvent) => {
      cancelFolderSwitch.current?.()
      const nextIndex: unknown = event.state?.gitnaFolderIndex
      if (restoringHistory.current) {
        if (nextIndex === historyIndex.current && window.location.href === historyHref.current) {
          restoringHistory.current = false
        } else if (typeof nextIndex === 'number' && nextIndex !== historyIndex.current) {
          window.history.go(historyIndex.current - nextIndex)
        }
        return
      }
      const isHome = isHomePath(window.location.pathname)
      const destination = new URL(event.state?.gitnaFolderURL ?? window.location.href)
      const current = new URL(activeFolderURL.current)
      if (destination.pathname === current.pathname && destination.search === current.search) {
        if (typeof nextIndex === 'number') historyIndex.current = nextIndex
        historyHref.current = window.location.href
        setHomeOpen(isHome)
        return
      }
      if (typeof nextIndex !== 'number') {
        window.location.reload()
        return
      }
      if (navigationGuard.current?.() === false) {
        restoringHistory.current = true
        window.history.go(historyIndex.current - nextIndex)
        return
      }
      historyIndex.current = nextIndex
      historyHref.current = window.location.href
      destination.hash = ''
      activeFolderURL.current = destination.href
      setHomeOpen(isHome)
      setFocusFolderOnReady(true)
      setSearchRequest(0)
      setDestination({
        folderURL: destination.href,
        folderPath: event.state?.gitnaFolderPath,
        openedAt: performance.now(),
      })
    }
    const onHashChange = () => {
      if (restoringHistory.current || typeof window.history.state?.gitnaFolderIndex === 'number') {
        return
      }
      window.history.replaceState(
        { ...window.history.state, gitnaFolderIndex: ++historyIndex.current },
        '',
      )
    }
    window.addEventListener('popstate', onPopState)
    window.addEventListener('hashchange', onHashChange)
    return () => {
      window.removeEventListener('popstate', onPopState)
      window.removeEventListener('hashchange', onHashChange)
    }
  }, [])

  useEffect(() => {
    if (prepared == null || folderPath != null) return
    const saveFolderPath = () => {
      const path = prepared.snapshot?.root
      const state = window.history.state
      if (path == null || state?.gitnaFolderURL !== folderURL || state.gitnaFolderPath === path) {
        return
      }
      window.history.replaceState({ ...state, gitnaFolderPath: path }, '')
    }
    saveFolderPath()
    return prepared.subscribe(saveFolderPath)
  }, [folderPath, folderURL, prepared])

  useEffect(() => {
    const onSearchShortcut = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        !event.shiftKey ||
        event.altKey ||
        event.key.toLowerCase() !== 'f'
      ) {
        return
      }
      event.preventDefault()
      setSearchRequest((request) => request + 1)
    }
    window.addEventListener('keydown', onSearchShortcut)
    return () => window.removeEventListener('keydown', onSearchShortcut)
  }, [])
  return (
    <>
      <ScrollbarGutterVariables />
      <WorkerPoolContext>
        <Theme>
          <RepositoryProvider
            key={folderURL}
            baseURL={folderURL}
            prepared={prepared}
            disconnect={disconnect}
          >
            <Workbench
              homeOpen={homeOpen}
              onHomeNavigate={navigateHome}
              folderURL={folderURL}
              folderPath={folderPath}
              openedAt={openedAt}
              firstOpen={firstOpen}
              searchRequest={searchRequest}
              focusOnReady={focusFolderOnReady}
              onFolderNavigate={navigateFolder}
              onNavigationGuardChange={registerNavigationGuard}
              onFolderSwitchCancellationChange={registerFolderSwitchCancellation}
            />
          </RepositoryProvider>
          <div id="dark-mode-portal-container" className="dark" data-theme="dark" />
          <div id="light-mode-portal-container" className="light" data-theme="light" />
        </Theme>
      </WorkerPoolContext>
    </>
  )
}
