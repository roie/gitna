import { useCallback, useEffect, useRef, useState } from 'react'
import { Theme } from '../lib/theme/theme-root'
import { createFolderRepository, RepositoryProvider } from '../repository/repository-provider'
import { isHomePath } from './navigation'
import { ScrollbarGutterVariables } from './scrollbar-gutter'
import { WorkerPoolContext } from './worker-pool'

type ReviewUI = typeof import('./workbench').Workbench

type Destination = {
  folderURL: string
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
  const [{ folderURL, folderPath, prepared, disconnect }, setDestination] =
    useState<Destination>(initialDestination)
  const [homeOpen, setHomeOpen] = useState(isHomePath(window.location.pathname))
  const activeFolderURL = useRef(folderURL)
  const [focusFolderOnReady, setFocusFolderOnReady] = useState(false)
  const navigationGuard = useRef<(() => boolean) | null>(null)
  const historyIndex = useRef<number>(window.history.state?.gitnaFolderIndex ?? 0)
  const historyHref = useRef(window.location.href)
  const restoringHistory = useRef(false)
  const registerNavigationGuard = useCallback((guard: (() => boolean) | null) => {
    navigationGuard.current = guard
  }, [])
  const navigateFolder = useCallback(async (href: string, folderPath: string, signal?: AbortSignal) => {
    const target = new URL(href, window.location.href)
    target.hash = ''
    if (target.origin !== window.location.origin) throw new Error('Invalid folder origin')
    const source = activeFolderURL.current
    const prepared = createFolderRepository(target.href)
    await prepared.refreshCurrentFolder()
    if (signal?.aborted || source !== activeFolderURL.current) return
    if (prepared.snapshot == null) throw new Error(prepared.error ?? 'Could not open folder')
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
    setDestination({ folderURL: target.href, folderPath, prepared })
  }, [])

  const navigateHome = useCallback((open: boolean) => {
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
      setDestination({ folderURL: destination.href, folderPath: event.state?.gitnaFolderPath })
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
              searchRequest={searchRequest}
              focusOnReady={focusFolderOnReady}
              onFolderNavigate={navigateFolder}
              onNavigationGuardChange={registerNavigationGuard}
            />
          </RepositoryProvider>
          <div id="dark-mode-portal-container" className="dark" data-theme="dark" />
          <div id="light-mode-portal-container" className="light" data-theme="light" />
        </Theme>
      </WorkerPoolContext>
    </>
  )
}
