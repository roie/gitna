import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from 'react'
import { createApi } from '../lib/api'
import { GitnaRepository } from './repository'

const RepositoryContext = createContext<GitnaRepository | null>(null)

export function createFolderRepository(baseURL?: string) {
  const repository = new GitnaRepository(
    createApi(baseURL),
    baseURL == null ? undefined : new URL('api/v1/events', baseURL).href,
  )
  repository.serverReachable = true
  return repository
}

export function RepositoryProvider({
  children,
  baseURL,
  prepared,
  disconnect,
}: {
  children: ReactNode
  baseURL?: string
  prepared?: GitnaRepository
  disconnect?: () => void
}) {
  const storeRef = useRef<GitnaRepository | null>(null)
  storeRef.current ??= prepared ?? createFolderRepository(baseURL)
  const repository = storeRef.current

  useEffect(() => {
    if (prepared == null) void repository.refreshCurrentFolder()
    return disconnect ?? repository.connectEvents()
  }, [repository, prepared, disconnect])

  return <RepositoryContext.Provider value={repository}>{children}</RepositoryContext.Provider>
}

export function useRepository(): GitnaRepository {
  const repository = useContext(RepositoryContext)
  if (repository == null) throw new Error('Missing Gitna repository provider')
  useSyncExternalStore(repository.subscribe, repository.getVersion, repository.getVersion)
  return repository
}
