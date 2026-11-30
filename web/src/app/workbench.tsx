import { isHomePath } from './navigation'
import type { FileContents, FileDiffMetadata } from '@pierre/diffs'
import { EditStateManager, type EditorViewState } from '@pierre/diffs/edit'
import { type CodeViewHandle, useWorkerPool } from '@pierre/diffs/react'
import { buildPaletteCommands } from './commands'
import type { ColorMode } from '@pierre/theming'
import { useThemeController } from '@pierre/theming/react'
import {
  Suspense,
  lazy,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

import { WorkbenchHeader } from './workbench-header'
import { Sidebar } from './sidebar'
import { Status } from '@/components/ui/status'
import { ReviewStatus } from '../features/viewer/review-status'
import { useViewSettings } from '../features/viewer/use-view-settings'
import {
  Viewer,
  worktreeDiffStateKeys,
  type GitnaComparisonActions,
  type GitnaConversationActions,
  type GitnaEditorActions,
  type GitnaFileAction,
  type GitnaViewerActions,
} from '../features/viewer/viewer'
import { themeCatalog, themeController } from '../lib/theme/theme-root'
import type { CommentMetadata } from '../lib/review-types'
import { ApiError, type DiffRequest, type DraftRecord } from '../lib/api'
import {
  ConversationsModel,
  type Conversation,
  type ConversationSurface,
} from '../lib/conversations'
import type { ContentSearchFile, FileDiff, ReviewIdentity, WorktreeFile } from '../lib/types'
import type { DarkThemeName, LightThemeName } from '../lib/theme/theme-names'
import type { LoadedReviewData } from '../features/viewer/review-data'
import { cn } from '../lib/cn'
import { savePreference } from '../lib/preferences'
import { DraftComment } from '../features/conversations/draft-comment'
import { relocateDraft } from '../features/conversations/draft-location'
import { Thread } from '../features/conversations/thread'
import { GlobalToastHost } from './connection-status'
import { folderDisplayName } from './opening'
import {
  FIRST_OPEN_LOADING_DELAY_MS,
  FOLDER_OPEN_LOADING_DELAY_MS,
  FolderOpenDeadline,
  LOADING_INDICATOR_DELAY_MS,
  Loading,
  useLoadingIndicatorVisibility,
} from '../components/ui/loading'
import {
  markDestinationStartup,
  useFolderSwitch,
  type FolderSwitchOperation,
} from './use-folder-switch'
import { Home } from '../features/home/home'
import { Blame } from '../features/viewer/blame'
import { ChangeGutter } from '../features/viewer/change-gutter'
import { Panes } from './panes'
import { Confirm } from '../components/modal'
import { SaveAs } from '../features/viewer/save-as'
import { UnsavedChanges } from '../features/viewer/unsaved-changes'
import { DraftRecovery } from '../features/viewer/draft-recovery'
import {
  getReviewTarget,
  useReviewTarget,
  type ReviewTarget,
} from '../features/viewer/use-review-target'
import { usePreview } from '../features/viewer/use-preview'
import { loadPDFPreview } from '../features/viewer/preview/deferred-pdf-preview'
import { SVGPreview } from '../features/viewer/preview/svg-preview'
import { MediaPreview, nativeMediaKind } from '../features/viewer/preview/media-preview'
import { FolderEmptyState, GitnaEmptyState } from './empty-state'
import { TabBar } from './tab-bar'
import {
  adaptGitnaFile,
  adaptWorktreeFile,
  diffImageAnnotations,
} from '../features/viewer/review-adapter'
import { ActionGuardError } from '../repository/repository'
import { useRepository } from '../repository/repository-provider'

const CommandPalette = lazy(() =>
  import('../features/command-palette/command-palette').then(({ CommandPalette }) => ({
    default: CommandPalette,
  })),
)
const FindInFiles = lazy(() =>
  import('../features/search/find-in-files').then(({ FindInFiles }) => ({ default: FindInFiles })),
)
let markdownModule: typeof import('../features/viewer/preview/markdown-preview') | undefined

async function loadMarkdownPreview() {
  return (markdownModule ??= await import('../features/viewer/preview/markdown-preview'))
}

const LazyMarkdownPreview = lazy(() =>
  loadMarkdownPreview().then(({ MarkdownPreview }) => ({ default: MarkdownPreview })),
)

function MarkdownPreview(props: ComponentProps<typeof LazyMarkdownPreview>) {
  const [Preview] = useState(() => markdownModule?.MarkdownPreview ?? LazyMarkdownPreview)
  return <Preview {...props} />
}

const rasterImagePattern = /\.(?:gif|jpe?g|png|webp)$/i

function remapWorktreePath(path: string, source: string, destination: string): string {
  if (path === source) return destination
  const sourcePrefix = `${source.replace(/\/$/, '')}/`
  if (!path.startsWith(sourcePrefix)) return path
  return `${destination.replace(/\/$/, '')}/${path.slice(sourcePrefix.length)}`
}

function previousWorktreePath(path: string, source: string, destination: string): string {
  return remapWorktreePath(path, destination, source)
}

function repositoryName(root: string): string {
  return folderDisplayName(root)
}

function updateViewerItems(
  viewer: CodeViewHandle<CommentMetadata, undefined>,
  current: LoadedReviewData,
  refreshed: LoadedReviewData,
  hasDraft: (path: string) => boolean,
): void {
  // An unsent comment draft lives only on the viewer item, so carry it over.
  const next = {
    ...refreshed,
    items: refreshed.items.map((item) => {
      if (item.annotations?.some(({ metadata }) => metadata.kind === 'draft')) return item
      const existing = viewer.getItem(item.id)
      const drafts =
        existing?.type === item.type
          ? existing.annotations?.filter(({ metadata }) => metadata.kind === 'draft')
          : undefined
      if (!drafts?.length) return item
      const placed = drafts.map((draft) =>
        relocateDraft(item, draft as Parameters<typeof relocateDraft>[1]),
      )
      return { ...item, annotations: [...(item.annotations ?? []), ...placed] } as typeof item
    }),
  }
  const sharedItemsMatch = current.items.every((item, index) => {
    const nextItem = next.items[index]
    return (
      item.id === nextItem?.id && item.type === nextItem.type && item.version === nextItem.version
    )
  })
  if (next.items.length > current.items.length && sharedItemsMatch) {
    viewer.getInstance()?.setItems(next.items)
    return
  }
  const sameItemKinds =
    next.items.length === current.items.length &&
    current.items.every((item, index) => {
      const nextItem = next.items[index]
      return item.id === nextItem?.id && item.type === nextItem.type
    })
  if (!sameItemKinds) {
    // Complete edits before reusing an ID for a different item kind. Pierre's
    // completion callback must still see the file item that owns the session.
    for (const item of current.items) {
      const existing = viewer.getItem(item.id)
      const replacement = next.items.find((candidate) => candidate.id === item.id)
      if (existing?.edit && replacement?.type !== existing.type) {
        viewer.updateItem({ ...existing, edit: false, version: (existing.version ?? 0) + 1 })
      }
    }
    viewer.getInstance()?.setItems(next.items)
    return
  }
  for (const item of next.items) {
    const existing = viewer.getItem(item.id)
    if (
      existing?.edit === true &&
      existing.type === item.type &&
      (item.type === 'file' || hasDraft(item.id))
    ) {
      // The live editor owns the draft, undo history, focus, and selection.
      // Refresh updates the surrounding review metadata, but must not replace
      // the item while a local edit session is active.
      continue
    }
    if (
      existing?.type === 'diff' &&
      item.type === 'diff' &&
      !item.fileDiff.isPartial &&
      existing.fileDiff.type === item.fileDiff.type &&
      existing.fileDiff.lang === item.fileDiff.lang &&
      existing.fileDiff.deletionLines.join('') === item.fileDiff.deletionLines.join('') &&
      viewer.getEditor(item.id)?.getText() === item.fileDiff.additionLines.join('')
    ) {
      viewer.updateItem({
        ...item,
        fileDiff: { ...item.fileDiff, cacheKey: existing.fileDiff.cacheKey },
      })
      continue
    }
    viewer.updateItem(item)
  }
}

function imageDiffRequest(target: ReviewTarget | null, repository: boolean): DiffRequest | null {
  const path = target?.selectedPath ?? target?.filePath
  if (path == null || !rasterImagePattern.test(path)) return null
  if (target?.filePath != null) return repository ? { scope: 'unstaged', path } : null
  if (target?.request == null) return null
  return { ...target.request, path, oldPath: target.oldPath }
}

/** Names the content each side of the open view shows, or null where code
 * cannot carry conversations. */
function conversationSurface(
  target: ReviewTarget | null,
  identity: ReviewIdentity | undefined,
  savedFile: boolean,
  unstaged: boolean,
): ConversationSurface | null {
  if (target == null) return null
  const worktree = { source: 'worktree' } as const
  if (target.comparison != null) return { view: 'file', additions: worktree, deletions: worktree }
  if (target.filePath != null) {
    if (!savedFile) return null
    // Without unstaged changes the file shows the staged code too.
    return unstaged
      ? { view: 'file', additions: worktree }
      : { view: 'file', additions: worktree, same: { source: 'index' } }
  }
  if (identity == null) return null
  const commit = (revision?: string) =>
    revision == null ? undefined : ({ source: 'commit', revision } as const)
  const after = commit(identity.after)
  switch (identity.scope) {
    case 'unstaged':
      return { view: 'worktree', additions: worktree, deletions: { source: 'index' } }
    case 'staged':
      return { view: 'index', additions: { source: 'index' }, deletions: commit(identity.before) }
    case 'commit':
    case 'compare':
      return after == null
        ? null
        : {
            view: identity.scope === 'commit' ? 'commit' : 'comparison',
            additions: after,
            deletions: commit(identity.before),
          }
  }
}

type WorkbenchProps = {
  homeOpen?: boolean
  onHomeNavigate?: (open: boolean) => void
  folderURL?: string
  folderPath?: string
  openedAt?: number
  firstOpen?: boolean
  onFolderSwitchCancellationChange?: (cancel: (() => void) | null) => void
  onFolderSwitchChange?: (path: string | null) => void
  navigating?: boolean
  searchRequest?: number
  focusOnReady?: boolean
  onFolderNavigate?: (href: string, folderPath: string, signal?: AbortSignal) => Promise<void>
  onNavigationGuardChange?: (guard: (() => boolean) | null) => void
}

export function Workbench({
  homeOpen: routedHomeOpen,
  onHomeNavigate,
  folderURL = window.location.href,
  folderPath,
  openedAt,
  firstOpen = false,
  onFolderSwitchCancellationChange,
  onFolderSwitchChange,
  navigating = false,
  searchRequest = 0,
  focusOnReady = false,
  onFolderNavigate,
  onNavigationGuardChange,
}: WorkbenchProps) {
  const repository = useRepository()
  const target = getReviewTarget(repository)
  const nativePath =
    target?.filePath != null && nativeMediaKind(target.filePath) != null ? target.filePath : null
  const targetKeyRef = useRef(target?.key)
  targetKeyRef.current = target?.key
  const firstRootRef = useRef(repository.snapshot?.root)
  firstRootRef.current ??= repository.snapshot?.root
  const searchKey =
    repository.snapshot?.root === firstRootRef.current ? undefined : repository.snapshot?.root
  const scopeKnownEmpty =
    (target?.request?.scope === 'staged' && repository.snapshot?.staged.length === 0) ||
    (target?.request?.scope === 'unstaged' && repository.snapshot?.unstaged.length === 0)
  const workerReady = useIsWorkerPoolReadyOrDisabled()
  const {
    diffStyle,
    setDiffStyle,
    collapseMode,
    setCollapseMode,
    overflow,
    setOverflow,
    showBackgrounds,
    setShowBackgrounds,
    inlineBlame,
    changeInlineBlame,
    diffIndicators,
    setDiffIndicators,
    lineNumbers,
    setLineNumbers,
  } = useViewSettings()
  const [fileTreeOverlayOpen, setFileTreeOverlayOpen] = useState(false)
  const [mobileViewport, setMobileViewport] = useState(false)
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [sidebarMode, setSidebarMode] = useState<'source' | 'search'>('source')
  const [searchMounted, setSearchMounted] = useState(false)
  const [searchFocusRequest, setSearchFocusRequest] = useState(0)
  const openFindInFiles = useCallback(() => {
    setSearchFocusRequest((request) => request + 1)
    setSidebarMode('search')
    if (window.matchMedia('(max-width: 767px)').matches) setFileTreeOverlayOpen(true)
    else setSidebarVisible(true)
  }, [])

  useEffect(() => {
    if (searchRequest === 0) return
    setCommandPaletteOpen(false)
    openFindInFiles()
  }, [openFindInFiles, searchRequest])
  const [searchResults, setSearchResults] = useState<ContentSearchFile[]>([])
  const [activeSearchMatch, setActiveSearchMatch] = useState<{
    path: string
    line: number
    column: number
  }>()
  const [pendingSearchReveal, setPendingSearchReveal] = useState<{
    path: string
    line: number
    column: number
  } | null>(null)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [paletteMounted, setPaletteMounted] = useState(false)
  useEffect(() => {
    if (sidebarMode === 'search') setSearchMounted(true)
    if (commandPaletteOpen) setPaletteMounted(true)
  }, [commandPaletteOpen, sidebarMode])
  const [commandPaletteInitialQuery, setCommandPaletteInitialQuery] = useState('')
  const [recentFilePaths, setRecentFilePaths] = useState<readonly string[]>([])
  const [showConversations, setShowConversations] = useState(() => {
    try {
      return localStorage.getItem('gitna:conversations') === 'true'
    } catch {
      return false
    }
  })
  const [conversationsToggled, setConversationsToggled] = useState(false)
  const changeShowConversations = (enabled: boolean) => {
    setConversationsToggled(true)
    setShowConversations(enabled)
    savePreference('gitna:conversations', String(enabled))
  }
  const scrollRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<CodeViewHandle<CommentMetadata, undefined> | null>(null)
  const [themesHydrated, setThemesHydrated] = useState(false)
  const approvedFileBudgetsRef = useRef(new Map<string, number>())
  const largeDraftBackupsRef = useRef(
    new Map<string, { record: DraftRecord; pending: Promise<void> }>(),
  )
  const [imageDiff, setImageDiff] = useState<FileDiff | null>(null)
  const [reviewActionError, setReviewActionError] = useState<string | null>(null)
  const [localHomeOpen, setLocalHomeOpen] = useState(false)
  const homeOpen = routedHomeOpen ?? localHomeOpen
  const setHomeOpen = onHomeNavigate ?? setLocalHomeOpen
  const [homeSwitchError, setHomeSwitchError] = useState<string | null>(null)
  const [worktreeFiles, setWorktreeFiles] = useState<ReadonlyMap<string, WorktreeFile>>(
    () => new Map(),
  )
  const [worktreeDrafts, setWorktreeDrafts] = useState<ReadonlyMap<string, FileContents>>(
    () => new Map(),
  )
  const [savingPath, setSavingPath] = useState<string | null>(null)
  const [recentlySavedPath, setRecentlySavedPath] = useState<string | null>(null)
  const [pendingTabClose, setPendingTabClose] = useState<{
    paths: string[]
    dirtyPaths: string[]
    closeComparison: boolean
  } | null>(null)
  const [pendingUntitledSaveAs, setPendingUntitledSaveAs] = useState<string | null>(null)
  const [recoverableDrafts, setRecoverableDrafts] = useState<readonly DraftRecord[]>([])
  const [draftRecoveryOpen, setDraftRecoveryOpen] = useState(false)
  const folderSwitchOperationRef = useRef<FolderSwitchOperation | null>(null)
  const allowFolderNavigationRef = useRef(false)
  const editorRepositoryRootRef = useRef<string | null>(null)
  const draftClientIdRef = useRef<string | null>(null)
  const [draftOpen, setDraftOpen] = useState(false)
  const reviewScope = target?.request?.scope
  const heldScope =
    draftOpen && (reviewScope === 'staged' || reviewScope === 'unstaged') ? reviewScope : null
  useEffect(() => repository.holdScope(heldScope), [heldScope, repository])
  // CodeView owns the imperative header root, so its save callback may outlive a React render.
  const savingPathRef = useRef<string | null>(null)
  const worktreeFilesRef = useRef(worktreeFiles)
  const worktreeDraftsRef = useRef(worktreeDrafts)
  const editorViewStatesRef = useRef(new Map<string, EditorViewState>())
  worktreeFilesRef.current = worktreeFiles
  worktreeDraftsRef.current = worktreeDrafts
  const [pendingFileAction, setPendingFileAction] = useState<{
    action: 'discard' | 'delete'
    path: string
    paths: string[]
  } | null>(null)
  const reviewRootRef = useRef<HTMLDivElement>(null)
  const destinationFocusRestored = useRef(false)
  const destinationInteracted = useRef(false)
  useEffect(() => {
    if (!focusOnReady || destinationFocusRestored.current || repository.snapshot == null) return
    if (!destinationInteracted.current && document.activeElement === document.body) {
      reviewRootRef.current?.focus({ preventScroll: true })
    }
    destinationFocusRestored.current = true
  }, [focusOnReady, repository.snapshot])
  const homeButtonRef = useRef<HTMLButtonElement>(null)
  const restoreHomeFocusRef = useRef(false)
  const revealedReviewRef = useRef<{
    viewer: ReturnType<CodeViewHandle<CommentMetadata, undefined>['getInstance']>
    targetKey: string
    path: string
  } | null>(null)
  const [reviewCacheNamespace] = useState(() => `${crypto.randomUUID()}:`)
  const themeState = useThemeController(themeController)

  useEffect(() => {
    setThemesHydrated(true)
    markDestinationStartup()
    const loadDrafts = repository.api.drafts
    if (loadDrafts != null) {
      let active = true
      void loadDrafts()
        .then((drafts) => {
          if (!active || drafts.length === 0) return
          setRecoverableDrafts(drafts)
          setDraftRecoveryOpen(true)
        })
        .catch(() => undefined)
      return () => {
        active = false
        folderSwitchOperationRef.current?.controller.abort()
      }
    }
    return () => folderSwitchOperationRef.current?.controller.abort()
  }, [repository.api])

  useEffect(() => {
    return () => folderSwitchOperationRef.current?.controller.abort()
  }, [])

  useEffect(() => {
    const root = repository.snapshot?.root
    if (homeOpen) document.title = 'Gitna'
    else if (root != null) document.title = `${repositoryName(root)} - Gitna`
  }, [homeOpen, repository.snapshot?.root])

  useEffect(() => {
    const path = repository.repositoryFilePath
    if (path == null) return
    setRecentFilePaths((current) =>
      [...current.filter((candidate) => candidate !== path), path].slice(-20),
    )
  }, [repository.repositoryFilePath])

  const untitledDocuments = repository.untitledDocuments()
  const untitledDraftKey = untitledDocuments
    .map((document) => `${document.id}:${document.revision}:${document.dirty}`)
    .join('|')

  useEffect(() => {
    const putDraft = repository.api.putDraft
    if (putDraft == null) return
    if (draftClientIdRef.current == null) {
      draftClientIdRef.current =
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    }
    const timers = untitledDocuments
      .filter((draft) => draft.dirty)
      .map((draft) =>
        window.setTimeout(() => {
          void repository
            .backUpUntitledDocument({
              schema: 1,
              documentId: draft.id,
              clientId: draftClientIdRef.current!,
              folderKey: draft.folderKey,
              path: draft.path,
              label: draft.label,
              revision: draft.revision,
              contents: draft.contents,
              baselineHash: draft.baselineHash,
              maxBytes: repository.draftMaxBytes(`untitled:${draft.id}`),
              updatedAt: new Date().toISOString(),
            })
            .catch((error: unknown) => {
              setReviewActionError(
                `Could not back up ${draft.label}: ${error instanceof Error ? error.message : String(error)}`,
              )
            })
        }, 500),
      )
    return () => timers.forEach((timer) => window.clearTimeout(timer))
  }, [repository.api, untitledDraftKey])

  useEffect(() => {
    const putDraft = repository.api.putDraft
    if (putDraft == null) return
    const timers: number[] = []
    for (const [path, draft] of worktreeDrafts) {
      const budget = approvedFileBudgetsRef.current.get(path)
      const baseline = worktreeFilesRef.current.get(path)
      if (budget == null || baseline == null || path.startsWith('untitled:')) continue
      timers.push(
        window.setTimeout(() => {
          const previous = largeDraftBackupsRef.current.get(path)
          if (previous?.record.contents === draft.contents && previous.record.path === path) return
          const record: DraftRecord = {
            schema: 1,
            documentId: previous?.record.documentId ?? crypto.randomUUID(),
            clientId: draftClientIdRef.current!,
            folderKey: repository.snapshot?.root,
            path,
            label: path,
            revision: (previous?.record.revision ?? 0) + 1,
            contents: draft.contents,
            baselineHash: baseline.hash,
            maxBytes: budget,
            updatedAt: new Date().toISOString(),
          }
          const pending = (previous?.pending ?? Promise.resolve())
            .then(async () => {
              await putDraft(record)
            })
            .catch((error: unknown) => {
              setReviewActionError(
                `Could not back up ${path}: ${error instanceof Error ? error.message : String(error)}`,
              )
            })
          largeDraftBackupsRef.current.set(path, { record, pending })
        }, 500),
      )
    }
    for (const [path, backup] of largeDraftBackupsRef.current) {
      if (worktreeDrafts.has(path)) continue
      const deleteDraft = repository.api.deleteDraft
      if (deleteDraft == null) continue
      largeDraftBackupsRef.current.delete(path)
      void backup.pending
        .then(() => deleteDraft(backup.record.documentId, backup.record.revision))
        .catch((error: unknown) =>
          setReviewActionError(
            `Could not remove draft backup: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
    }
    return () => timers.forEach((timer) => window.clearTimeout(timer))
  }, [repository.api, repository.snapshot?.root, worktreeDrafts])

  useEffect(() => {
    const root = repository.snapshot?.root
    if (root == null) return
    if (editorRepositoryRootRef.current != null && editorRepositoryRootRef.current !== root) {
      approvedFileBudgetsRef.current.clear()
      largeDraftBackupsRef.current.clear()
      setWorktreeFiles(new Map())
      setWorktreeDrafts(new Map())
      setRecentlySavedPath(null)
    }
    editorRepositoryRootRef.current = root
  }, [repository.snapshot?.root])

  useEffect(() => {
    if (recentlySavedPath == null) return
    const timer = window.setTimeout(() => setRecentlySavedPath(null), 1500)
    return () => window.clearTimeout(timer)
  }, [recentlySavedPath])

  useEffect(() => {
    const rename = repository.worktreeRename
    if (rename == null) return
    approvedFileBudgetsRef.current = new Map(
      [...approvedFileBudgetsRef.current].map(([path, budget]) => [
        remapWorktreePath(path, rename.source, rename.destination),
        budget,
      ]),
    )
    largeDraftBackupsRef.current = new Map(
      [...largeDraftBackupsRef.current].map(([path, backup]) => [
        remapWorktreePath(path, rename.source, rename.destination),
        backup,
      ]),
    )
    setWorktreeFiles((current) => {
      const next = new Map<string, WorktreeFile>()
      for (const [path, file] of current) {
        const destination = remapWorktreePath(path, rename.source, rename.destination)
        next.set(destination, { ...file, path: destination })
      }
      return next
    })
    setWorktreeDrafts((current) => {
      const next = new Map<string, FileContents>()
      for (const [path, file] of current) {
        const destination = remapWorktreePath(path, rename.source, rename.destination)
        next.set(destination, { ...file, name: destination })
      }
      return next
    })
  }, [repository.worktreeRename?.version])

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 767px)')
    const update = (matches: boolean) => {
      setMobileViewport(matches)
      setDiffStyle(matches ? 'unified' : 'split')
      if (!matches) setFileTreeOverlayOpen(false)
    }
    const onChange = (event: MediaQueryListEvent) => update(event.matches)
    update(mediaQuery.matches)
    mediaQuery.addEventListener('change', onChange)
    return () => mediaQuery.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'l') {
        event.preventDefault()
        setDiffStyle((style) => (style === 'split' ? 'unified' : 'split'))
        return
      }
      if (!event.altKey || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) {
        return
      }
      const snapshot = repository.snapshot
      const scope = target?.request?.scope
      if (snapshot == null || (scope !== 'staged' && scope !== 'unstaged')) return
      const changes = scope === 'staged' ? snapshot.staged : snapshot.unstaged
      if (changes.length === 0) return
      event.preventDefault()
      const selectedPath = target?.selectedPath
      const current = changes.findIndex((change) => change.path === selectedPath)
      const offset = event.key === 'ArrowDown' ? 1 : -1
      const next =
        current < 0
          ? offset > 0
            ? 0
            : changes.length - 1
          : (current + offset + changes.length) % changes.length
      repository.select(scope, changes[next]!.path)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [repository, repository.generation, target?.key, target?.selectedPath])

  useEffect(() => {
    const openPalette = (event: KeyboardEvent) => {
      if (
        homeOpen ||
        event.key.toLocaleLowerCase() !== 'k' ||
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing
      ) {
        return
      }
      event.preventDefault()
      if (event.repeat) return
      setCommandPaletteOpen((open) => !open)
    }
    window.addEventListener('keydown', openPalette)
    return () => window.removeEventListener('keydown', openPalette)
  }, [homeOpen])

  const loadRepositoryFile = useCallback(
    async (path: string, signal: AbortSignal): Promise<LoadedReviewData> => {
      try {
        const untitled = repository.untitledDocument(path)
        if (untitled != null) {
          const loaded: WorktreeFile = { path, content: untitled.contents, hash: '' }
          setWorktreeFiles((current) => new Map(current).set(path, loaded))
          return adaptWorktreeFile(loaded, repository.generation, undefined, reviewCacheNamespace)
        }
        const loaded = await repository.api.readWorktreeFile(
          path,
          approvedFileBudgetsRef.current.get(path),
          worktreeFilesRef.current.get(path),
        )
        signal.throwIfAborted()
        const rename = repository.worktreeRename
        const previousPath =
          rename == null ? path : previousWorktreePath(path, rename.source, rename.destination)
        const previousDraft = worktreeDraftsRef.current.get(previousPath)
        const storedDraft =
          worktreeDraftsRef.current.get(path) ??
          (previousDraft == null ? undefined : { ...previousDraft, name: path })
        const draft = storedDraft
        if (draft == null) {
          const previous = worktreeFilesRef.current.get(path)
          if (previous != null && previous.hash !== loaded.hash) {
            EditStateManager.clear('file', `${reviewCacheNamespace}worktree:${path}`)
          }
          setWorktreeFiles((current) => new Map(current).set(path, loaded))
        }
        const baseline =
          draft == null
            ? loaded
            : (worktreeFilesRef.current.get(path) ??
              worktreeFilesRef.current.get(previousPath) ??
              loaded)
        return adaptWorktreeFile(
          { ...baseline, path },
          repository.generation,
          draft,
          reviewCacheNamespace,
        )
      } catch (error) {
        const draft = worktreeDraftsRef.current.get(path)
        const baseline = worktreeFilesRef.current.get(path)
        if (draft != null && baseline != null) {
          if (error instanceof ApiError && error.code === 'file-not-found') {
            setReviewActionError(
              `${path} no longer exists on disk. Your unsaved changes are kept, but Save will fail until the file is restored.`,
            )
          }
          return adaptWorktreeFile(baseline, repository.generation, draft, reviewCacheNamespace)
        }
        const unavailableTextFile =
          error instanceof ApiError &&
          (error.code === 'binary-file' || error.code === 'file-too-large')
        if (!unavailableTextFile) throw error
        if (error.code === 'file-too-large' && !rasterImagePattern.test(path)) throw error
        if (/\.(md|markdown|mdown|mkdn)$/i.test(path)) throw error
        if (!repository.snapshot?.repository) {
          if (!rasterImagePattern.test(path)) throw error
          const diff = await repository.api.compareWorktreeFiles(path, path, signal)
          if (diff.tooLarge || diff.after.image == null) throw error
          return adaptGitnaFile(diff, repository.generation, reviewCacheNamespace)
        }
        const diff = await repository.api.diff({ scope: 'unstaged', path })
        return adaptGitnaFile(diff, repository.generation, reviewCacheNamespace)
      }
    },
    [repository, reviewCacheNamespace],
  )
  const getDrafts = useCallback(() => worktreeDraftsRef.current, [])
  const hasEditorState = useCallback((path: string) => editorViewStatesRef.current.has(path), [])
  const {
    errorMessage,
    failedTargetKey,
    fileErrorCode,
    handleNativeReady,
    largeFileWarning,
    loadMoreReview,
    loadState,
    renderedTargetKeyRef,
    reviewData,
    reviewDataRef,
    reviewIdentity,
    setLargeFileWarning,
    setLoadState,
    reviewAttempt,
    setReviewAttempt,
  } = useReviewTarget({
    draftOpen,
    getDrafts,
    hasEditorState,
    loadRepositoryFile,
    repository,
    reviewCacheNamespace,
    setReviewActionError,
    target,
    targetKeyRef,
    updateViewerItems,
    viewerRef,
  })
  const previewFile = reviewData?.items[0]
  const previewFilePath = previewFile?.type === 'file' ? previewFile.file.name : undefined
  const {
    cachedPreviewPath,
    claimScroll,
    handleEditorScroll,
    handlePreviewMount,
    handlePreviewScroll,
    markdownPath,
    openingPreviewPath,
    previewLabel,
    previewLayoutMode,
    previewMode,
    previewPath,
    setPreviewMode,
    svgPath,
  } = usePreview(previewFilePath, scrollRef, viewerRef)
  const [previewHeaderHeight, setPreviewHeaderHeight] = useState(44)
  const handleReviewScroll = useCallback(
    (scrollTop: number) => {
      const scroller = scrollRef.current
      if (scroller == null) return
      const remaining = scroller.scrollHeight - scrollTop - scroller.clientHeight
      if (remaining <= scroller.clientHeight) void loadMoreReview()
      handleEditorScroll()
    },
    [handleEditorScroll, loadMoreReview],
  )

  const selectedImageRequest = useMemo(
    () => imageDiffRequest(target, repository.snapshot?.repository === true),
    [
      repository.snapshot?.repository,
      target?.filePath,
      target?.key,
      target?.oldPath,
      target?.selectedPath,
    ],
  )

  useEffect(() => {
    setImageDiff(null)
    if (selectedImageRequest == null) return
    let active = true
    repository.api
      .diff(selectedImageRequest)
      .then((diff) => {
        if (active && (diff.before.image != null || diff.after.image != null)) setImageDiff(diff)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [repository.api, repository.generation, selectedImageRequest])

  const colorMode: ColorMode = themesHydrated ? themeState.mode : 'system'
  const viewerThemeType = themesHydrated ? themeState.resolvedColorScheme : colorMode
  const lightThemeName = themesHydrated
    ? themeState.lightThemeName
    : themeCatalog.defaultLightThemeName
  const darkThemeName = themesHydrated
    ? themeState.darkThemeName
    : themeCatalog.defaultDarkThemeName
  const setColorMode = useCallback((mode: ColorMode) => themeController.setColorMode(mode), [])
  const setLightThemeName = useCallback(
    (name: LightThemeName) => themeController.setThemeNameForScheme('light', name),
    [],
  )
  const setDarkThemeName = useCallback(
    (name: DarkThemeName) => themeController.setThemeNameForScheme('dark', name),
    [],
  )
  const applyCollapseMode = useCallback(
    (mode: 'expanded' | 'collapsed') => {
      const viewer = viewerRef.current
      if (viewer == null || reviewData == null) return
      for (const sourceItem of reviewData.items) {
        const item = viewer.getItem(sourceItem.id)
        if (item == null || item.collapsed === (mode === 'collapsed')) continue
        item.collapsed = mode === 'collapsed'
        item.version = typeof item.version === 'number' ? item.version + 1 : 1
        viewer.updateItem(item)
      }
    },
    [reviewData],
  )

  const handleToggleCollapseMode = useCallback(() => {
    const next = collapseMode === 'expanded' ? 'collapsed' : 'expanded'
    setCollapseMode(next)
    applyCollapseMode(next)
  }, [applyCollapseMode, collapseMode, setCollapseMode])

  const goToLine = useCallback(
    (line: number, column = 0) => {
      const path = target?.filePath
      const viewer = viewerRef.current
      if (path == null || viewer == null) return false
      const item = viewer.getItem(path)
      if (item?.type !== 'file') return false
      const lineCount = item.file.contents.split('\n').length
      const clampedLine = Math.max(1, Math.min(lineCount, line))
      viewer.scrollTo({ type: 'line', id: path, lineNumber: clampedLine, align: 'center' })
      // SAFETY: Editable file items expose Pierre's Editor through the narrower DiffsEditor interface.
      const editor = viewer.getEditor(path) as unknown as
        | {
            focus(options: { lineNumber: number; character: number; preventScroll: boolean }): void
          }
        | undefined
      if (editor == null) return false
      editor.focus({ lineNumber: clampedLine, character: column, preventScroll: true })
      return true
    },
    [target?.filePath],
  )

  const handleEditorReady = useCallback(() => {
    if (pendingSearchReveal != null && target?.filePath === pendingSearchReveal.path) {
      if (goToLine(pendingSearchReveal.line, pendingSearchReveal.column))
        setPendingSearchReveal(null)
    }
  }, [goToLine, pendingSearchReveal, target?.filePath])

  const handleViewerReady = useCallback(() => {
    if (target?.filePath != null || target?.selectedPath == null) {
      revealedReviewRef.current = null
      return
    }
    if (reviewData == null || renderedTargetKeyRef.current !== target.key) return
    const handle = viewerRef.current
    const viewer = handle?.getInstance()
    if (viewer == null) return
    const previousReveal = revealedReviewRef.current
    // A background refresh is not navigation; let CodeView preserve its reading anchor.
    if (
      previousReveal?.viewer === viewer &&
      previousReveal.targetKey === target.key &&
      previousReveal.path === target.selectedPath
    )
      return
    const itemId = reviewData.treeSource.pathToItemId.get(target.selectedPath)
    if (itemId == null || handle?.getItem(itemId) == null) return
    const reveal = { viewer, targetKey: target.key, path: target.selectedPath }
    revealedReviewRef.current = reveal
    requestAnimationFrame(() => {
      if (revealedReviewRef.current !== reveal || viewerRef.current?.getInstance() !== viewer)
        return
      handle.scrollTo({
        type: 'item',
        id: itemId,
        align: 'start',
        behavior: 'instant',
      })
    })
  }, [reviewData, target?.filePath, target?.key, target?.selectedPath])

  useEffect(() => {
    handleViewerReady()
  }, [handleViewerReady])

  const [markdownRender, setMarkdownRender] = useState<{
    path: string
    value: string | null
    failed: boolean
  } | null>(null)
  if (markdownRender != null && markdownRender.path !== markdownPath) setMarkdownRender(null)
  const onMarkdownRendered = useCallback((path: string, value: string | null, failed: boolean) => {
    setMarkdownRender({ path, value, failed })
  }, [])
  const previewValue =
    previewPath == null
      ? null
      : (worktreeDrafts.get(previewPath)?.contents ??
        worktreeFiles.get(previewPath)?.content ??
        null)
  const markdownLoadingVisible = useLoadingIndicatorVisibility(
    markdownPath != null &&
      previewMode !== 'editor' &&
      (markdownRender == null || markdownRender.value !== previewValue),
    markdownPath,
    undefined,
    previewMode === 'editor' ||
      (markdownRender?.failed === true && markdownRender.value === previewValue),
  )
  const previewVisible =
    previewMode !== 'editor' &&
    (markdownPath == null ||
      markdownPath !== openingPreviewPath ||
      markdownRender?.path === markdownPath ||
      markdownLoadingVisible)
  const visibleMode = previewVisible ? previewMode : 'editor'
  const comparisonPending = target?.request?.scope === 'compare' && repository.compareLoading
  const comparisonError = target?.request?.scope === 'compare' ? repository.compareError : null
  const surfaceState = comparisonPending
    ? 'fetching'
    : comparisonError != null
      ? 'error'
      : loadState === 'error' && (failedTargetKey !== target?.key || errorMessage == null)
        ? 'fetching'
        : loadState
  const viewerAvailable =
    workerReady && themesHydrated && surfaceState === 'ready' && reviewData != null

  useEffect(() => {
    if (
      !viewerAvailable ||
      reviewData.items.length === 0 ||
      visibleMode === 'editor' ||
      previewFilePath == null
    )
      return
    let frame = 0
    let resizeObserver: ResizeObserver | null = null
    let mutationObserver: MutationObserver | null = null
    let scroller: HTMLDivElement | null = null
    let root: ShadowRoot | null = null
    let update: (() => void) | null = null
    const attach = () => {
      scroller = scrollRef.current
      const header = scroller
        ?.querySelector('diffs-container')
        ?.shadowRoot?.querySelector<HTMLElement>('[data-diffs-header]')
      if (header == null || scroller == null) {
        frame = requestAnimationFrame(attach)
        return
      }
      const viewport = scroller
      const shadowRoot = header.getRootNode() as ShadowRoot
      root = shadowRoot
      update = () =>
        setPreviewHeaderHeight(
          Math.max(0, header.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top),
        )
      update()
      resizeObserver = new ResizeObserver(update)
      resizeObserver.observe(header)
      resizeObserver.observe(viewport)
      viewport.addEventListener('scroll', update)
      if (visibleMode === 'preview') {
        const hideEditor = () => {
          for (const pre of shadowRoot.querySelectorAll<HTMLElement>('pre')) {
            pre.inert = true
            pre.setAttribute('aria-hidden', 'true')
          }
        }
        hideEditor()
        mutationObserver = new MutationObserver(hideEditor)
        mutationObserver.observe(shadowRoot, { childList: true, subtree: true })
      }
    }
    attach()
    return () => {
      cancelAnimationFrame(frame)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      if (update != null) scroller?.removeEventListener('scroll', update)
      for (const pre of root?.querySelectorAll<HTMLElement>('pre') ?? []) {
        pre.inert = false
        pre.removeAttribute('aria-hidden')
      }
    }
  }, [viewerAvailable, reviewData, visibleMode, previewFilePath])

  useEffect(() => {
    if (!viewerAvailable || imageDiff == null || selectedImageRequest == null) return
    const viewer = viewerRef.current
    const itemId = reviewData.treeSource.pathToItemId.get(selectedImageRequest.path)
    const item = itemId == null ? null : viewer?.getItem(itemId)
    if (viewer == null || item?.type !== 'diff') return
    item.annotations = [
      ...(item.annotations ?? []).filter((annotation) => annotation.metadata.kind !== 'image'),
      ...diffImageAnnotations(imageDiff, selectedImageRequest.path),
    ]
    item.version = typeof item.version === 'number' ? item.version + 1 : 1
    viewer.updateItem(item)
    handleViewerReady()
  }, [handleViewerReady, imageDiff, reviewData, selectedImageRequest, viewerAvailable])

  const backendDisabledReason = repository.getActionDisabledReason('display')
  const openFolderDisabledReason = repository.getActionDisabledReason('open-folder')
  const workingScope =
    target?.request?.scope === 'staged' || target?.request?.scope === 'unstaged'
      ? target.request.scope
      : null
  const [conversationsModel, setConversationsModel] = useState<ConversationsModel | null>(null)
  useEffect(() => {
    const api = repository.api.conversations
    if (!showConversations || api == null || repository.snapshot == null) return
    const model = new ConversationsModel(api)
    setConversationsModel(model)
    return () => {
      model.dispose()
      setConversationsModel(null)
    }
  }, [repository.api, repository.snapshot == null, showConversations])
  const repositoryGeneration = repository.generation
  const connected = repository.connectionState === 'connected'
  useEffect(() => {
    // File edits move code under existing threads, so relocate them.
    if (conversationsModel != null && connected) void conversationsModel.refresh()
  }, [conversationsModel, repositoryGeneration, connected])
  const gitnaActions: GitnaViewerActions | undefined =
    workingScope == null
      ? undefined
      : {
          scope: workingScope,
          cacheNamespace: reviewCacheNamespace,
          canOpenFile(path) {
            return repository.canOpenRepositoryFile(path)
          },
          kindForPath(path) {
            const list =
              workingScope === 'staged'
                ? repository.snapshot?.staged
                : repository.snapshot?.unstaged
            return list?.find((change) => change.path === path)?.kind
          },
          async loadDiff(path) {
            const list =
              workingScope === 'staged'
                ? repository.snapshot?.staged
                : repository.snapshot?.unstaged
            const change = list?.find((candidate) => candidate.path === path)
            return repository.api.diff({
              scope: workingScope,
              path,
              oldPath: change?.oldPath,
            })
          },
          onFileAction(action: GitnaFileAction, path: string) {
            const reason = repository.getActionDisabledReason()
            if (reason != null) {
              setReviewActionError(reason)
              return
            }
            setReviewActionError(null)
            const list =
              workingScope === 'staged'
                ? repository.snapshot?.staged
                : repository.snapshot?.unstaged
            const change = list?.find((candidate) => candidate.path === path)
            const paths = change?.oldPath ? [change.oldPath, path] : [path]
            if (action === 'discard' || action === 'delete') {
              setPendingFileAction({ action, path, paths })
              return
            }
            void repository
              .mutate({ op: action, paths })
              .catch((error: unknown) =>
                setReviewActionError(error instanceof Error ? error.message : String(error)),
              )
          },
          onOpenFile(path) {
            void repository
              .openRepositoryFile(path, true)
              .catch((error: unknown) =>
                setReviewActionError(error instanceof Error ? error.message : String(error)),
              )
          },
          onRevealFile(path) {
            void repository
              .revealPath(path)
              .catch((error: unknown) =>
                setReviewActionError(error instanceof Error ? error.message : String(error)),
              )
          },
          onPatch(request) {
            const reason = repository.getActionDisabledReason()
            if (reason != null) return Promise.reject(new ActionGuardError(reason))
            setReviewActionError(null)
            return repository.mutate(request)
          },
          onError: setReviewActionError,
          disabledReason: backendDisabledReason,
        }

  const gitnaOpenFileAction =
    repository.activeReview !== 'commit' || repository.commitDiff == null
      ? undefined
      : {
          ariaLabel: (path: string) => `Open ${path} in Repository`,
          canOpenFile: (path: string) => repository.canOpenRepositoryFile(path),
          onOpenFile: (path: string) => {
            void repository
              .openRepositoryFile(path, true)
              .catch((error: unknown) =>
                setReviewActionError(error instanceof Error ? error.message : String(error)),
              )
          },
        }

  const dirtyPathsKey = [
    ...worktreeDrafts.keys(),
    ...untitledDocuments
      .filter((document) => document.dirty)
      .map((document) => `untitled:${document.id}`),
  ].join('\0')
  const dirtyPaths = useMemo(
    () => new Set(dirtyPathsKey === '' ? [] : dirtyPathsKey.split('\0')),
    [dirtyPathsKey],
  )
  useEffect(() => {
    conversationsModel?.setUnsavedCount(dirtyPaths.size)
  }, [conversationsModel, dirtyPaths.size])
  const getUnsavedCount = useCallback(() => {
    const drafts = worktreeDraftsRef.current
    return (
      drafts.size +
      repository
        .untitledDocuments()
        .filter((document) => document.dirty && !drafts.has(`untitled:${document.id}`)).length
    )
  }, [repository])
  const unsavedCount = getUnsavedCount()
  const confirmFolderDeparture = useCallback(() => {
    if (repository.busy || savingPathRef.current != null) return false
    return (
      getUnsavedCount() === 0 ||
      window.confirm('You have unsaved file changes. Leave this folder and discard them?')
    )
  }, [getUnsavedCount, repository])
  useEffect(() => {
    onNavigationGuardChange?.(confirmFolderDeparture)
    return () => onNavigationGuardChange?.(null)
  }, [confirmFolderDeparture, onNavigationGuardChange])
  useEffect(() => {
    if (unsavedCount === 0) return
    const protectDrafts = (event: BeforeUnloadEvent) => {
      if (!allowFolderNavigationRef.current && getUnsavedCount() > 0) event.preventDefault()
    }
    window.addEventListener('beforeunload', protectDrafts)
    return () => window.removeEventListener('beforeunload', protectDrafts)
  }, [getUnsavedCount, unsavedCount])
  const gitnaComparisonActions: GitnaComparisonActions | undefined =
    target?.comparison == null
      ? undefined
      : {
          leftDirty: dirtyPaths.has(target.comparison.leftPath),
          leftPath: target.comparison.leftPath,
          rightDirty: dirtyPaths.has(target.comparison.rightPath),
          rightPath: target.comparison.rightPath,
          onSwap: () => repository.swapRepositoryFileComparison(),
        }
  const openHome = useCallback(() => {
    setCommandPaletteOpen(false)
    setHomeSwitchError(null)
    setHomeOpen(true)
  }, [setHomeOpen])
  const hideHome = useCallback(() => {
    restoreHomeFocusRef.current = true
    setHomeOpen(false)
  }, [setHomeOpen])
  useEffect(() => {
    if (homeOpen || !restoreHomeFocusRef.current) return
    restoreHomeFocusRef.current = false
    homeButtonRef.current?.focus()
  }, [homeOpen])
  const {
    cancelFolderSwitch,
    switchingPath,
    validatingFolder,
    openFolderInNewTab,
    pendingFolderSwitch,
    performFolderSwitch,
    requestFolderSwitch,
    setPendingFolderSwitch,
  } = useFolderSwitch({
    allowFolderNavigationRef,
    closeHome: hideHome,
    colorMode,
    operationRef: folderSwitchOperationRef,
    getUnsavedCount,
    folderURL,
    onFolderNavigate,
    repository,
    setHomeOpen,
    setHomeSwitchError,
    setReviewActionError,
  })
  const closeHome = () => {
    if (isHomePath(new URL(folderURL).pathname) && repository.snapshot != null) {
      if (confirmFolderDeparture()) void performFolderSwitch(repository.snapshot.root, true)
    } else {
      hideHome()
    }
  }
  const closeRepositoryFiles = useCallback(
    (paths: readonly string[], closeComparison = false) => {
      const uniquePaths = [...new Set(paths)].filter((path) =>
        repository.repositoryOpenPaths.includes(path),
      )
      if (uniquePaths.length === 0 && !closeComparison) return
      const dirty = uniquePaths.filter(
        (path) => dirtyPaths.has(path) || worktreeDraftsRef.current.has(path),
      )
      if (dirty.length > 0) {
        setPendingTabClose({ paths: uniquePaths, dirtyPaths: dirty, closeComparison })
        return
      }
      repository.closeRepositoryFiles(uniquePaths, closeComparison)
    },
    [dirtyPaths, repository],
  )
  const handleWorktreeEditChange = useCallback(
    (path: string, file: FileContents, viewState: EditorViewState) => {
      editorViewStatesRef.current.set(path, viewState)
      repository.updateUntitledContent(path, file.contents)
      setRecentlySavedPath((current) => (current === path ? null : current))
      const next = new Map(worktreeDraftsRef.current)
      const baseline = worktreeFilesRef.current.get(path)
      if (
        savingPathRef.current !== path &&
        baseline != null &&
        baseline.content === file.contents
      ) {
        next.delete(path)
      } else next.set(path, file)
      worktreeDraftsRef.current = next
      setWorktreeDrafts(next)
    },
    [repository],
  )
  const baselineLoadsRef = useRef(new Map<string, Promise<void>>())
  const diffDraftsRef = useRef(new Map<string, FileContents | undefined>())
  const diffBaselinesRef = useRef(new Map<string, { diff: FileDiffMetadata; file: WorktreeFile }>())
  const handleDiffEdit = useCallback(
    (path: string, file: FileContents, diff: FileDiffMetadata) => {
      const reviewedContents = diff.additionLines.join('')
      const cached = worktreeFilesRef.current.get(path)
      const bound = diffBaselinesRef.current.get(path)
      if (
        !worktreeDraftsRef.current.has(path) &&
        cached != null &&
        cached.content !== reviewedContents &&
        !(bound?.diff === diff && bound.file === cached)
      ) {
        const nextFiles = new Map(worktreeFilesRef.current)
        nextFiles.delete(path)
        worktreeFilesRef.current = nextFiles
        setWorktreeFiles(nextFiles)
      }
      const saved = worktreeFilesRef.current.get(path)?.content ?? reviewedContents
      if (!worktreeDraftsRef.current.has(path) && file.contents === saved) return
      EditStateManager.clear('file', `${reviewCacheNamespace}worktree:${path}`)
      if (!worktreeFilesRef.current.has(path) && !baselineLoadsRef.current.has(path)) {
        const load = repository.api
          .readWorktreeFile(path)
          .then((loaded) => {
            if (worktreeFilesRef.current.has(path)) return
            if (loaded.content !== reviewedContents) {
              throw new Error(`${path} changed on disk. Your unsaved changes are kept.`)
            }
            const nextFiles = new Map(worktreeFilesRef.current).set(path, loaded)
            worktreeFilesRef.current = nextFiles
            setWorktreeFiles(nextFiles)
            diffBaselinesRef.current.set(path, { diff, file: loaded })
          })
          .catch((error: unknown) =>
            setReviewActionError(error instanceof Error ? error.message : String(error)),
          )
          .finally(() => baselineLoadsRef.current.delete(path))
        baselineLoadsRef.current.set(path, load)
      }
      setRecentlySavedPath((current) => (current === path ? null : current))
      const next = new Map(worktreeDraftsRef.current)
      const baseline = worktreeFilesRef.current.get(path)
      if (baseline != null) diffBaselinesRef.current.set(path, { diff, file: baseline })
      if (
        savingPathRef.current !== path &&
        baseline != null &&
        baseline.content === file.contents
      ) {
        next.delete(path)
      } else next.set(path, { ...file, name: path })
      diffDraftsRef.current.set(path, next.get(path))
      worktreeDraftsRef.current = next
      setWorktreeDrafts(next)
    },
    [repository, reviewCacheNamespace],
  )
  useEffect(() => {
    for (const [path, draft] of diffDraftsRef.current) {
      if (worktreeDrafts.get(path) === draft) continue
      diffDraftsRef.current.delete(path)
      for (const key of worktreeDiffStateKeys(reviewCacheNamespace, path)) {
        EditStateManager.clear('file-diff', key)
      }
    }
  }, [reviewCacheNamespace, worktreeDrafts])
  const saveWorktreeFileNow = useCallback(
    async (path: string): Promise<boolean> => {
      await baselineLoadsRef.current.get(path)
      const baseline = worktreeFilesRef.current.get(path)
      const draft = worktreeDraftsRef.current.get(path)
      if (baseline == null || draft == null || savingPathRef.current != null) return false
      const reason = repository.getActionDisabledReason()
      if (reason != null) {
        setReviewActionError(reason)
        return false
      }
      const submittedContent = draft.contents
      savingPathRef.current = path
      setSavingPath(path)
      setReviewActionError(null)
      try {
        const approvedBudget = approvedFileBudgetsRef.current.get(path)
        const maxBytes =
          approvedBudget == null
            ? undefined
            : Math.max(approvedBudget, new TextEncoder().encode(submittedContent).length)
        const saved = await repository.saveWorktreeFile(
          path,
          submittedContent,
          baseline.hash,
          maxBytes,
        )
        if (maxBytes != null) approvedFileBudgetsRef.current.set(path, maxBytes)
        const nextFiles = new Map(worktreeFilesRef.current).set(path, saved)
        worktreeFilesRef.current = nextFiles
        setWorktreeFiles(nextFiles)
        const bound = diffBaselinesRef.current.get(path)
        if (bound?.file === baseline) {
          diffBaselinesRef.current.set(path, { diff: bound.diff, file: saved })
        }
        const activeDraft = worktreeDraftsRef.current.get(path)
        if (activeDraft?.contents === submittedContent) {
          const nextDrafts = new Map(worktreeDraftsRef.current)
          nextDrafts.delete(path)
          worktreeDraftsRef.current = nextDrafts
          setWorktreeDrafts(nextDrafts)
          setRecentlySavedPath(path)
        }
      } catch (error) {
        setReviewActionError(
          error instanceof ApiError && error.code === 'file-not-found'
            ? `${path} no longer exists on disk, so it was not saved. Your unsaved changes are kept.`
            : error instanceof Error
              ? error.message
              : String(error),
        )
        return false
      } finally {
        const activeDraft = worktreeDraftsRef.current.get(path)
        if (activeDraft?.contents === worktreeFilesRef.current.get(path)?.content) {
          const nextDrafts = new Map(worktreeDraftsRef.current)
          nextDrafts.delete(path)
          worktreeDraftsRef.current = nextDrafts
          setWorktreeDrafts(nextDrafts)
        }
        savingPathRef.current = null
        setSavingPath(null)
      }
      return !worktreeDraftsRef.current.has(path)
    },
    [repository],
  )
  const saveInFlightRef = useRef<Promise<boolean> | null>(null)
  const saveWorktreeFile = useCallback(
    async (path: string): Promise<boolean> => {
      let waited = false
      while (saveInFlightRef.current != null) {
        waited = true
        await saveInFlightRef.current.catch(() => false)
      }
      if (waited && !worktreeDraftsRef.current.has(path)) return true
      const save = saveWorktreeFileNow(path)
      saveInFlightRef.current = save
      try {
        return await save
      } finally {
        if (saveInFlightRef.current === save) saveInFlightRef.current = null
      }
    },
    [saveWorktreeFileNow],
  )
  const savePendingTabs = useCallback(async () => {
    const pending = pendingTabClose
    if (pending == null) return
    const untitled = pending.dirtyPaths.find((path) => repository.isUntitledPath(path))
    if (untitled != null) {
      setPendingUntitledSaveAs(untitled)
      return
    }
    for (const path of pending.paths) {
      if (!worktreeDraftsRef.current.has(path)) continue
      if (!(await saveWorktreeFile(path))) return
    }
    if (pending.paths.some((path) => worktreeDraftsRef.current.has(path))) return
    setPendingTabClose(null)
    repository.closeRepositoryFiles(pending.paths, pending.closeComparison)
  }, [pendingTabClose, repository, saveWorktreeFile])

  const discardPendingTabs = useCallback(async () => {
    const pending = pendingTabClose
    if (pending == null) return
    try {
      for (const path of pending.dirtyPaths) {
        if (repository.isUntitledPath(path)) await repository.discardUntitledDocument(path)
      }
      setWorktreeDrafts((current) => {
        const next = new Map(current)
        for (const path of pending.dirtyPaths) next.delete(path)
        return next
      })
      setPendingTabClose(null)
      repository.closeRepositoryFiles(pending.paths, pending.closeComparison)
    } catch (error) {
      setReviewActionError(error instanceof Error ? error.message : String(error))
    }
  }, [pendingTabClose, repository])

  const requestSave = useCallback(
    (path: string) => {
      if (repository.isUntitledPath(path)) {
        setPendingUntitledSaveAs(path)
        return
      }
      void saveWorktreeFile(path)
    },
    [repository, saveWorktreeFile],
  )
  const gitnaEditorActions: GitnaEditorActions | undefined =
    target?.filePath != null && worktreeFiles.has(target.filePath)
      ? {
          changeScopes(path) {
            const scopes: Array<'unstaged' | 'staged'> = []
            if (repository.snapshot?.unstaged.some((change) => change.path === path)) {
              scopes.push('unstaged')
            }
            if (repository.snapshot?.staged.some((change) => change.path === path)) {
              scopes.push('staged')
            }
            return scopes
          },
          dirtyPaths,
          recentlySavedPath,
          saving: savingPath != null,
          disabledReason: backendDisabledReason,
          onChange: handleWorktreeEditChange,
          onOpenChange: (scope, path) => repository.select(scope, path),
          onSave: requestSave,
          ...(previewPath == null
            ? {}
            : { previewMode, onPreviewModeChange: setPreviewMode, previewLabel }),
        }
      : undefined
  const conversationSurfaceKey = JSON.stringify(
    conversationSurface(
      target,
      reviewIdentity?.key === target?.key ? reviewIdentity?.identity : undefined,
      gitnaEditorActions != null && !repository.isUntitledPath(target?.filePath ?? ''),
      target?.filePath != null && repository.hasChange('unstaged', target.filePath),
    ),
  )
  const gitnaConversations = useMemo<GitnaConversationActions | undefined>(() => {
    const surface = JSON.parse(conversationSurfaceKey) as ConversationSurface | null
    return conversationsModel == null || surface == null
      ? undefined
      : {
          model: conversationsModel,
          surface,
          visible: showConversations,
          renderThread: (conversation, model) => (
            <Thread conversation={conversation} model={model} />
          ),
          renderDraftComment: (props) => <DraftComment {...props} />,
        }
  }, [conversationsModel, conversationSurfaceKey, showConversations])

  useEffect(() => {
    const path = target?.filePath
    const viewer = viewerRef.current
    const item = path == null ? null : viewer?.getItem(path)
    if (path == null || viewer == null || item?.type !== 'file' || viewer.getEditor(path) != null)
      return
    item.version = typeof item.version === 'number' ? item.version + 1 : 1
    viewer.updateItem(item)
  }, [dirtyPaths, recentlySavedPath, savingPath, target?.filePath])

  useEffect(() => {
    const onSave = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return
      if (
        target?.filePath == null &&
        event.target instanceof Node &&
        scrollRef.current?.contains(event.target) === true
      ) {
        const paths = (reviewDataRef.current?.items ?? []).flatMap((item) => {
          if (item.edit !== true) return []
          const path = item.type === 'diff' ? item.fileDiff.name : item.file.name
          return worktreeDraftsRef.current.has(path) ? [path] : []
        })
        if (paths.length === 0) return
        event.preventDefault()
        for (const path of paths) void saveWorktreeFile(path)
        return
      }
      const path = target?.filePath
      if (
        path == null ||
        (!worktreeDraftsRef.current.has(path) && !repository.isUntitledPath(path))
      )
        return
      event.preventDefault()
      requestSave(path)
    }
    window.addEventListener('keydown', onSave)
    return () => window.removeEventListener('keydown', onSave)
  }, [dirtyPaths, repository, requestSave, saveWorktreeFile, target?.filePath])

  const toggleSidebar = useCallback(() => {
    if (window.matchMedia('(max-width: 767px)').matches) {
      setFileTreeOverlayOpen((visible) => !visible)
      return
    }
    setSidebarVisible((visible) => !visible)
  }, [])

  const paletteFileHistory = useMemo(
    () => [
      ...recentFilePaths.filter((path) => !repository.repositoryOpenPaths.includes(path)),
      ...repository.repositoryOpenPaths,
    ],
    [recentFilePaths, repository.repositoryOpenPaths],
  )

  const searchOrdinaryPalette = useCallback(
    (query: string, includeIgnored: boolean) =>
      void repository.searchOrdinaryFiles(query, paletteFileHistory, includeIgnored),
    [paletteFileHistory, repository],
  )

  useEffect(() => {
    const onGoToLine = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'g') {
        return
      }
      event.preventDefault()
      setCommandPaletteInitialQuery(':')
      setCommandPaletteOpen(true)
    }
    window.addEventListener('keydown', onGoToLine)
    return () => window.removeEventListener('keydown', onGoToLine)
  }, [])

  useSyncExternalStore(
    useCallback(
      (listener: () => void) => conversationsModel?.subscribe(listener) ?? (() => {}),
      [conversationsModel],
    ),
    () => conversationsModel?.version ?? 0,
  )
  const openConversation = useCallback(
    async (conversation: Conversation) => {
      const { anchor } = conversation
      const path = conversation.location?.path ?? conversation.path
      conversationsModel?.setExpanded(conversation.id, true)
      const { location } = conversation
      const openFile = async () => {
        setPendingSearchReveal({ path, line: location?.startLine ?? anchor.startLine, column: 1 })
        await repository.openRepositoryFile(path, true)
      }
      // A diff exists only while the file has changes there; without one, the
      // file itself shows the same code.
      const openDiff = (scope: 'staged' | 'unstaged') =>
        repository.hasChange(scope, path) ? repository.select(scope, path) : openFile()
      // The file is gone; show the deletion of the content Git still has.
      if (location?.source === 'index') {
        await openDiff('unstaged')
        return
      }
      if (location?.source === 'commit' && location.revision != null) {
        if (location.revision === repository.snapshot?.headOid) {
          await openDiff('staged')
          return
        }
        await repository.openCompare(
          location.revision.slice(0, 12),
          repository.snapshot?.headOid?.slice(0, 12) ?? 'HEAD',
        )
        const file = repository.compareFiles.find((candidate) => candidate.path === path)
        if (file != null) repository.selectCompareFile(file)
        return
      }
      if (anchor.source === 'worktree') {
        await openFile()
        return
      }
      const head = repository.snapshot?.headOid
      if (anchor.view === 'worktree' || (anchor.view === 'index' && anchor.source === 'index')) {
        await openDiff(anchor.view === 'worktree' ? 'unstaged' : 'staged')
        return
      }
      if (anchor.view === 'index' && anchor.revision === head) {
        await openDiff('staged')
        return
      }
      const [from, to] =
        anchor.side === 'additions'
          ? [anchor.against, anchor.revision]
          : [anchor.revision, anchor.against]
      const file = { path, kind: 'modified' } as const
      if (anchor.view === 'comparison' && from != null && to != null) {
        await repository.openCompare(from.slice(0, 12), to.slice(0, 12))
        repository.selectCompareFile(file)
        return
      }
      // A staged-diff anchor on a commit that is no longer HEAD lives on in that commit.
      const commit = anchor.view === 'commit' ? (to ?? anchor.revision) : anchor.revision
      if (commit == null) return
      await repository.openCommit(commit, undefined, false, file)
    },
    [conversationsModel, repository],
  )
  const conversationsPane = useMemo(
    () =>
      conversationsModel == null
        ? undefined
        : {
            model: conversationsModel,
            initial: !conversationsToggled,
            onOpen: (conversation: Conversation) => {
              setFileTreeOverlayOpen(false)
              void openConversation(conversation)
            },
          },
    [conversationsModel, conversationsToggled, openConversation],
  )
  const paletteCommands = useMemo(
    () =>
      buildPaletteCommands({
        backendDisabledReason,
        colorMode,
        diffStyle,
        fileTreeOverlayOpen,
        mobileViewport,
        openFindInFiles,
        openFolderDisabledReason,
        openHome,
        previewLabel,
        previewMode,
        previewPath,
        repository,
        requestFolderSwitch,
        saveWorktreeFile,
        setColorMode,
        setDiffStyle,
        setPendingUntitledSaveAs,
        setPreviewMode,
        setSidebarMode,
        sidebarVisible,
        target,
        toggleSidebar,
        worktreeDrafts,
      }),
    [
      colorMode,
      diffStyle,
      fileTreeOverlayOpen,
      previewMode,
      previewPath,
      previewLabel,
      mobileViewport,
      openHome,
      repository,
      repository.branches,
      repository.busy,
      backendDisabledReason,
      openFindInFiles,
      openFolderDisabledReason,
      repository.folders?.recent,
      repository.generation,
      repository.snapshot?.root,
      requestFolderSwitch,
      saveWorktreeFile,
      sidebarVisible,
      target,
      setColorMode,
      setDiffStyle,
      setPreviewMode,
      toggleSidebar,
      worktreeDrafts,
    ],
  )

  const untitledSaveBudget =
    pendingUntitledSaveAs == null ? undefined : repository.draftMaxBytes(pendingUntitledSaveAs)
  const [retryingFolder, setRetryingFolder] = useState(false)
  const deadline =
    retryingFolder || openedAt == null
      ? undefined
      : openedAt + (firstOpen ? FIRST_OPEN_LOADING_DELAY_MS : FOLDER_OPEN_LOADING_DELAY_MS)
  const snapshotAt = repository.firstSnapshotAt
  const paneDeadline =
    deadline != null && snapshotAt != null && snapshotAt >= deadline
      ? snapshotAt + LOADING_INDICATOR_DELAY_MS
      : deadline
  const readyToPreload = repository.snapshot != null
  useEffect(() => {
    if (!readyToPreload || typeof window.requestIdleCallback !== 'function') return
    let cancelled = false
    let idle = window.requestIdleCallback(() => {
      void loadMarkdownPreview()
        .catch(() => {})
        .then(() => {
          if (!cancelled) {
            idle = window.requestIdleCallback(() => {
              void loadPDFPreview().catch(() => {})
            })
          }
        })
    })
    return () => {
      cancelled = true
      window.cancelIdleCallback(idle)
    }
  }, [readyToPreload])
  useEffect(() => {
    onFolderSwitchCancellationChange?.(cancelFolderSwitch)
    return () => onFolderSwitchCancellationChange?.(null)
  }, [cancelFolderSwitch, onFolderSwitchCancellationChange])
  useEffect(() => onFolderSwitchChange?.(switchingPath), [onFolderSwitchChange, switchingPath])
  useEffect(() => {
    if (!navigating) return
    repository.validatingFolder = true
    return () => {
      if (folderSwitchOperationRef.current == null) repository.validatingFolder = false
    }
  }, [navigating, repository])

  return (
    <FolderOpenDeadline.Provider value={paneDeadline}>
      <div
        className="contents"
        onPointerDownCapture={() => {
          destinationInteracted.current = true
        }}
        onKeyDownCapture={() => {
          destinationInteracted.current = true
        }}
      >
        <ReviewGrid containerRef={reviewRootRef} sidebarVisible={sidebarVisible}>
          {!homeOpen && (
            <WorkbenchHeader
              appVersion={repository.snapshot?.appVersion ?? 'dev'}
              className="z-40 [grid-area:header]"
              collapseMode={collapseMode}
              colorMode={colorMode}
              darkThemeName={darkThemeName}
              diffIndicators={diffIndicators}
              diffStyle={diffStyle}
              fileTreeAvailable={!homeOpen}
              fileTreeOverlayOpen={fileTreeOverlayOpen}
              homeButtonRef={homeButtonRef}
              initialUrl={folderPath ?? repository.folders?.current.path ?? ''}
              pendingPath={switchingPath}
              lightThemeName={lightThemeName}
              lineNumbers={lineNumbers}
              overflow={overflow}
              onOpenHome={openHome}
              onOpenCommandPalette={() => setCommandPaletteOpen(true)}
              onOpenFolder={(path) => requestFolderSwitch(path, false)}
              backendDisabledReason={backendDisabledReason}
              openFolderDisabledReason={openFolderDisabledReason}
              onOpenFolderInNewTab={openFolderInNewTab}
              onRemoveRecentFolder={(path) => repository.removeRecentFolder(path)}
              onRevealFolder={async () => {
                setReviewActionError(null)
                try {
                  await repository.revealFolder()
                } catch (error) {
                  setReviewActionError(error instanceof Error ? error.message : String(error))
                }
              }}
              recentFolders={repository.folders?.recent}
              onToggleCollapseMode={handleToggleCollapseMode}
              onToggleFileTreeOverlay={() => setFileTreeOverlayOpen((open) => !open)}
              setColorMode={setColorMode}
              setDarkThemeName={setDarkThemeName}
              setDiffIndicators={setDiffIndicators}
              setDiffStyle={setDiffStyle}
              setLightThemeName={setLightThemeName}
              setLineNumbers={setLineNumbers}
              setOverflow={setOverflow}
              inlineBlame={inlineBlame}
              setInlineBlame={changeInlineBlame}
              conversations={showConversations}
              setConversations={
                repository.api.conversations == null ? undefined : changeShowConversations
              }
              setShowBackgrounds={setShowBackgrounds}
              showBackgrounds={showBackgrounds}
            />
          )}
          {homeOpen && (
            <Home
              catalog={repository.folders}
              error={repository.foldersError}
              loading={repository.foldersLoading}
              opening={repository.busy}
              switchError={homeSwitchError}
              onBack={closeHome}
              onClearSwitchError={() => setHomeSwitchError(null)}
              onOpenFolder={(path) => requestFolderSwitch(path, true)}
              backendDisabledReason={backendDisabledReason}
              openFolderDisabledReason={openFolderDisabledReason}
              onOpenFolderInNewTab={openFolderInNewTab}
              onRefresh={() => void repository.refreshFolders()}
              onRemoveRecentFolder={(path) => repository.removeRecentFolder(path)}
            />
          )}
          <div
            aria-hidden={homeOpen || undefined}
            className={homeOpen ? 'hidden' : 'contents'}
            inert={homeOpen || validatingFolder || navigating || undefined}
          >
            {themesHydrated && (
              <Sidebar
                ariaLabel={sidebarMode === 'search' ? 'Search' : 'Source Control'}
                className={cn(
                  '[grid-area:viewer] md:[grid-area:tree]',
                  !sidebarVisible && 'md:hidden',
                )}
                mobileOverlayOpen={fileTreeOverlayOpen}
                onMobileClose={() => setFileTreeOverlayOpen(false)}
                scrollRef={scrollRef}
              >
                {(searchMounted || sidebarMode === 'search') && (
                  <Suspense
                    fallback={
                      <Loading>
                        <Status className="h-full" title="Loading search…" />
                      </Loading>
                    }
                  >
                    <FindInFiles
                      key={searchKey}
                      active={sidebarMode === 'search'}
                      focusRequest={searchFocusRequest}
                      api={repository.api}
                      folderLabel={
                        folderDisplayName(repository.snapshot?.root ?? '') || 'current folder'
                      }
                      onBack={() => setSidebarMode('source')}
                      onResultsChange={setSearchResults}
                      onOpen={(path, line, column) => {
                        setActiveSearchMatch({ path, line, column })
                        setPendingSearchReveal(
                          target?.filePath === path && goToLine(line, column)
                            ? null
                            : { path, line, column },
                        )
                        setFileTreeOverlayOpen(false)
                        void repository.openRepositoryFile(path, true)
                      }}
                    />
                  </Suspense>
                )}
                <Panes
                  active={sidebarMode === 'source'}
                  onFindInFiles={openFindInFiles}
                  conversations={showConversations ? conversationsPane : undefined}
                  onSearchCommits={() => {
                    setCommandPaletteInitialQuery('#')
                    setCommandPaletteOpen(true)
                  }}
                />
              </Sidebar>
            )}
            <div className="flex min-h-0 flex-col [grid-area:viewer]">
              <TabBar
                dirtyPaths={dirtyPaths}
                onClose={closeRepositoryFiles}
                onError={setReviewActionError}
              />
              <div className="relative min-h-0 flex-1">
                {nativePath != null && (
                  <div
                    className={cn(
                      'h-full min-h-0',
                      reviewData != null && 'invisible absolute inset-0',
                    )}
                    aria-hidden={reviewData != null || undefined}
                    inert={reviewData != null}
                  >
                    <MediaPreview
                      key={`${repository.snapshot?.root}:${nativePath}`}
                      path={nativePath}
                      onReady={handleNativeReady}
                    />
                  </div>
                )}
                {repository.snapshot == null ? (
                  repository.error != null ? (
                    <Status
                      className="h-full"
                      error
                      title="Couldn’t load folder"
                      message={repository.error}
                      onRetry={() => {
                        setRetryingFolder(true)
                        void repository.refreshCurrentFolder()
                      }}
                    />
                  ) : (
                    <Loading deadline={deadline}>
                      <Status className="h-full" title="Loading repository…" />
                    </Loading>
                  )
                ) : nativePath != null && reviewData == null ? null : repository.snapshot
                    .repository === false && target == null ? (
                  <FolderEmptyState />
                ) : (surfaceState === 'ready' ||
                    (surfaceState === 'fetching' && scopeKnownEmpty)) &&
                  ((scopeKnownEmpty && !draftOpen) ||
                    (reviewData != null && reviewData.items.length === 0)) ? (
                  <GitnaEmptyState scope={target?.request?.scope} />
                ) : viewerAvailable && reviewData != null ? (
                  <div
                    className={cn(
                      'relative h-full min-h-0',
                      previewPath != null && 'markdown-file-view',
                      previewPath != null && visibleMode === 'preview' && 'markdown-preview-open',
                      previewPath != null &&
                        visibleMode === 'split' &&
                        'grid grid-cols-2 max-[700px]:grid-cols-1 max-[700px]:grid-rows-2',
                      markdownPath != null && visibleMode === 'split' && 'markdown-split-view',
                    )}
                    style={
                      { '--markdown-header-height': `${previewHeaderHeight}px` } as CSSProperties
                    }
                  >
                    {target != null && renderedTargetKeyRef.current !== target.key && (
                      <Loading operation={target.key}>
                        <Status
                          title={target.filePath == null ? 'Fetching diff…' : 'Opening file…'}
                          className="pointer-events-none absolute inset-0 z-20 [&>section]:w-fit [&>section]:rounded [&>section]:border [&>section]:border-border [&>section]:bg-background"
                        />
                      </Loading>
                    )}
                    <div
                      className="h-full min-h-0"
                      onWheelCapture={() => claimScroll('editor')}
                      onTouchMoveCapture={() => claimScroll('editor')}
                      onKeyDownCapture={(event) => claimScroll('editor', event.key)}
                    >
                      <Viewer
                        className="code-view h-full"
                        diffStyle={diffStyle}
                        overflow={overflow}
                        showBackgrounds={showBackgrounds}
                        diffIndicators={diffIndicators}
                        lineNumbers={lineNumbers}
                        scrollRef={scrollRef}
                        themeType={viewerThemeType}
                        viewerRef={viewerRef}
                        initialItems={reviewData.items}
                        editStateNamespace={reviewCacheNamespace}
                        onDiffEdit={handleDiffEdit}
                        dirtyPaths={dirtyPaths}
                        gitnaActions={gitnaActions}
                        gitnaComparisonActions={gitnaComparisonActions}
                        gitnaEditorActions={gitnaEditorActions}
                        gitnaOpenFileAction={gitnaOpenFileAction}
                        gitnaConversations={gitnaConversations}
                        onDraftChange={setDraftOpen}
                        onScroll={handleReviewScroll}
                        onViewerReady={handleViewerReady}
                        onEditorReady={handleEditorReady}
                        searchMatches={
                          sidebarMode === 'search'
                            ? searchResults.find((file) => file.path === target?.filePath)?.matches
                            : undefined
                        }
                        activeSearchMatch={
                          activeSearchMatch?.path === target?.filePath
                            ? activeSearchMatch
                            : undefined
                        }
                      />
                    </div>
                    {target?.filePath != null &&
                      repository.snapshot?.repository === true &&
                      gitnaEditorActions != null &&
                      (previewPath == null || visibleMode !== 'preview') && (
                        <ChangeGutter
                          key={repository.snapshot.root}
                          path={target.filePath}
                          indexRevision={repository.snapshot.indexRevision ?? repository.generation}
                          maxBytes={approvedFileBudgetsRef.current.get(target.filePath)}
                          contents={
                            worktreeDrafts.get(target.filePath)?.contents ??
                            worktreeFiles.get(target.filePath)?.content
                          }
                          api={repository.api}
                          scrollRef={scrollRef}
                        />
                      )}
                    {inlineBlame &&
                      target?.filePath != null &&
                      repository.snapshot?.repository === true &&
                      gitnaEditorActions != null &&
                      (previewPath == null || visibleMode === 'editor') && (
                        <Blame
                          key={`${repository.snapshot.root}:${target.filePath}`}
                          path={target.filePath}
                          contentHash={worktreeFiles.get(target.filePath)?.hash}
                          headOid={repository.snapshot.headOid}
                          dirty={dirtyPaths.has(target.filePath)}
                          maxBytes={approvedFileBudgetsRef.current.get(target.filePath)}
                          api={repository.api}
                          scrollRef={scrollRef}
                          viewerRef={viewerRef}
                          onOpenCommit={async (history) => {
                            if (history.oid == null) return
                            await repository.loadCommitDetails(history.oid)
                            const files = repository.commitFiles[history.oid]
                            if (files == null)
                              throw new Error(
                                repository.filesError[history.oid] ?? 'Commit details unavailable',
                              )
                            const path = history.commitPath ?? history.path
                            const file = files.find(
                              (file) => file.path === path || file.oldPath === path,
                            ) ?? { path, kind: 'modified' as const }
                            repository.selectCommitFile(
                              history.oid,
                              history.summary ?? history.oid,
                              file,
                            )
                          }}
                        />
                      )}
                    {previewPath != null &&
                      (previewMode !== 'editor' || cachedPreviewPath === previewPath) && (
                        <div
                          className={cn(
                            'flex min-h-0 flex-col bg-background',
                            !previewVisible && 'invisible pointer-events-none',
                            previewLayoutMode === 'preview'
                              ? 'absolute inset-x-0 bottom-0 z-10'
                              : cn(
                                  'h-full border-l border-border max-[700px]:border-l-0 max-[700px]:border-t',
                                  !previewVisible &&
                                    'absolute right-0 top-0 w-1/2 max-[700px]:top-auto max-[700px]:bottom-0 max-[700px]:h-1/2 max-[700px]:w-full',
                                ),
                          )}
                          aria-hidden={!previewVisible || undefined}
                          inert={!previewVisible}
                          onWheelCapture={() => claimScroll('preview')}
                          onTouchMoveCapture={() => claimScroll('preview')}
                          onKeyDownCapture={(event) => claimScroll('preview', event.key)}
                          style={
                            previewLayoutMode === 'preview'
                              ? { top: previewHeaderHeight }
                              : undefined
                          }
                        >
                          {previewLayoutMode === 'split' && (
                            <div
                              className="flex shrink-0 items-center border-b border-border px-4 text-xs text-muted-foreground"
                              style={{ height: previewHeaderHeight }}
                            >
                              Preview
                            </div>
                          )}
                          <div className="relative min-h-0 flex-1">
                            {markdownLoadingVisible && (
                              <Status
                                title="Rendering Markdown…"
                                message="Preparing the Markdown preview."
                                className="pointer-events-none absolute inset-0 z-10 bg-background"
                              />
                            )}
                            <Suspense fallback={null}>
                              {svgPath != null ? (
                                <SVGPreview
                                  key={svgPath}
                                  value={previewValue}
                                  active={previewMode !== 'editor'}
                                />
                              ) : (
                                <MarkdownPreview
                                  key={markdownPath}
                                  onRendered={onMarkdownRendered}
                                  scrollRef={handlePreviewMount}
                                  onScroll={handlePreviewScroll}
                                  onOpenPath={(path) => {
                                    void repository
                                      .openRepositoryFile(path, true)
                                      .catch((error: unknown) =>
                                        setReviewActionError(
                                          error instanceof Error ? error.message : String(error),
                                        ),
                                      )
                                  }}
                                  path={previewPath}
                                  value={previewValue}
                                  active={previewMode !== 'editor'}
                                />
                              )}
                            </Suspense>
                          </div>
                        </div>
                      )}
                  </div>
                ) : (
                  <div className="grid h-full min-h-0 [&>*]:h-full">
                    <ReviewStatus
                      deadline={
                        reviewAttempt === 0 &&
                        repository.selection == null &&
                        (reviewScope === 'staged' || reviewScope === 'unstaged')
                          ? paneDeadline
                          : undefined
                      }
                      operation={target?.key}
                      contentKind={target?.filePath == null ? 'diff' : 'file'}
                      errorMessage={
                        largeFileWarning != null && largeFileWarning.path === target?.filePath
                          ? `This file is ${(largeFileWarning!.sizeBytes / 1048576).toFixed(2)} MiB. Opening it may use a lot of memory or make this tab unresponsive. Very long lines and millions of lines are especially demanding.`
                          : (comparisonError ?? errorMessage ?? repository.error)
                      }
                      onOpenAnyway={
                        largeFileWarning?.path === target?.filePath && largeFileWarning != null
                          ? () => {
                              approvedFileBudgetsRef.current.set(
                                largeFileWarning.path,
                                largeFileWarning.sizeBytes,
                              )
                              setLargeFileWarning(null)
                              setLoadState('fetching')
                              setReviewAttempt((attempt) => attempt + 1)
                            }
                          : undefined
                      }
                      onRetry={
                        fileErrorCode === 'unsupported-encoding' ||
                        fileErrorCode === 'binary-file' ||
                        fileErrorCode === 'file-too-large'
                          ? undefined
                          : () => {
                              if (
                                target?.request?.scope === 'compare' &&
                                repository.compare != null
                              ) {
                                void repository.openCompare(
                                  repository.compare.from,
                                  repository.compare.to,
                                  repository.compare.label,
                                )
                              }
                              setReviewAttempt((attempt) => attempt + 1)
                            }
                      }
                      suppressError={
                        loadState === 'error' &&
                        (repository.connectionState !== 'connected' ||
                          errorMessage === 'Failed to fetch' ||
                          repository.error === 'Failed to fetch')
                      }
                      state={surfaceState}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        </ReviewGrid>
        <GlobalToastHost
          actionError={reviewActionError}
          onDismissActionError={() => setReviewActionError(null)}
          toasts={[
            ...(conversationsModel?.error == null || !connected
              ? []
              : [
                  {
                    id: 'conversation-error',
                    title: conversationsModel.error,
                    severity: 'error' as const,
                    onDismiss: () => conversationsModel.dismissError(),
                  },
                ]),
            ...(conversationsModel?.recentlyDeletedMessage == null
              ? []
              : [
                  {
                    id: 'conversation-message-deleted',
                    title: 'Comment deleted',
                    severity: 'info' as const,
                    onDismiss: () => conversationsModel.dismissDeletedMessage(),
                    action: {
                      label: 'Undo',
                      onClick: () => {
                        const { conversation, message } = conversationsModel.recentlyDeletedMessage!
                        void conversationsModel.setMessageDeleted(conversation, message, false)
                      },
                    },
                  },
                ]),
            ...(conversationsModel?.recentlyDeleted == null
              ? []
              : [
                  {
                    id: 'conversation-deleted',
                    title: 'Conversation deleted',
                    severity: 'info' as const,
                    onDismiss: () => conversationsModel.dismissDeleted(),
                    action: {
                      label: 'Undo',
                      onClick: () =>
                        void conversationsModel.setDeleted(
                          conversationsModel.recentlyDeleted!,
                          false,
                        ),
                    },
                  },
                ]),
          ]}
        />
        {(paletteMounted || commandPaletteOpen) && (
          <Suspense
            fallback={
              <Loading pending={commandPaletteOpen}>
                <Status
                  title="Opening command palette…"
                  message="Preparing commands and search."
                  className="pointer-events-none fixed inset-0 z-50"
                />
              </Loading>
            }
          >
            <CommandPalette
              commands={paletteCommands}
              searchCommits={
                repository.snapshot?.repository ? repository.api.searchCommits : undefined
              }
              repositoryKey={`${repository.snapshot?.root}:${repository.snapshot?.headOid}`}
              onOpenCommit={(oid, subject, currentBranch) => {
                setHomeOpen(false)
                if (currentBranch) {
                  setSidebarMode('source')
                  if (mobileViewport) setFileTreeOverlayOpen(true)
                  else setSidebarVisible(true)
                }
                return repository.openCommit(oid, subject, currentBranch)
              }}
              error={repository.ordinarySearchError}
              externalFileResults={repository.ordinarySearchResults}
              fileSearchComplete={repository.ordinarySearchComplete}
              fileResultIncludeIgnored={repository.ordinarySearchResultIncludeIgnored}
              fileResultQuery={repository.ordinarySearchResultQuery}
              folderLabel={folderDisplayName(repository.snapshot?.root ?? '') || 'Folder'}
              searching={repository.ordinarySearchLoading}
              supportsIgnoredFiles={repository.snapshot?.repository ?? false}
              open={commandPaletteOpen && !homeOpen}
              initialQuery={commandPaletteInitialQuery}
              onClose={() => {
                setCommandPaletteOpen(false)
                setCommandPaletteInitialQuery('')
              }}
              onError={setReviewActionError}
              onFileQueryChange={searchOrdinaryPalette}
              onGoToLine={goToLine}
              onOpenFile={(path) => {
                setHomeOpen(false)
                return repository.openRepositoryFile(path, true)
              }}
            />
          </Suspense>
        )}
        {pendingFolderSwitch != null && (
          <Confirm
            title="Discard unsaved changes and switch folder?"
            message={`${unsavedCount} unsaved ${unsavedCount === 1 ? 'file' : 'files'} will be discarded.`}
            confirmLabel="Discard and switch"
            onCancel={() => setPendingFolderSwitch(null)}
            disabledReason={repository.getActionDisabledReason('open-folder')}
            onConfirm={() => {
              const pending = pendingFolderSwitch
              setPendingFolderSwitch(null)
              void performFolderSwitch(pending.path, pending.returnHome, pending.focusTarget).catch(
                (error: unknown) =>
                  setReviewActionError(error instanceof Error ? error.message : String(error)),
              )
            }}
          />
        )}
        {draftRecoveryOpen && recoverableDrafts.length > 0 && (
          <DraftRecovery
            drafts={recoverableDrafts}
            onClose={() => setDraftRecoveryOpen(false)}
            onRestore={(draft) => {
              void repository.restoreDraft(draft).then(() => {
                setRecoverableDrafts((current) =>
                  current.filter((candidate) => candidate.documentId !== draft.documentId),
                )
                setDraftRecoveryOpen(false)
              })
            }}
            onDiscard={(draft) => {
              if (repository.api.deleteDraft == null) return
              void repository.api
                .deleteDraft(draft.documentId, draft.revision)
                .then(() => {
                  setRecoverableDrafts((current) =>
                    current.filter((candidate) => candidate.documentId !== draft.documentId),
                  )
                  if (recoverableDrafts.length <= 1) setDraftRecoveryOpen(false)
                })
                .catch((error: unknown) =>
                  setReviewActionError(
                    `Could not discard ${draft.label}: ${error instanceof Error ? error.message : String(error)}`,
                  ),
                )
            }}
          />
        )}
        {pendingTabClose != null && (
          <UnsavedChanges
            dirtyPaths={pendingTabClose.dirtyPaths}
            saveDisabledReason={savingPath == null ? backendDisabledReason : 'Saving changes…'}
            onCancel={() => setPendingTabClose(null)}
            onDiscard={() => void discardPendingTabs()}
            onSave={() => void savePendingTabs()}
          />
        )}
        {pendingUntitledSaveAs != null && (
          <SaveAs
            documentPath={pendingUntitledSaveAs}
            initialPath={`${repository.untitledDocument(pendingUntitledSaveAs)?.label ?? 'untitled'}.txt`}
            onClose={() => setPendingUntitledSaveAs(null)}
            onError={setReviewActionError}
            onSaved={(path, file) => {
              const source = pendingUntitledSaveAs
              const budget = untitledSaveBudget
              if (budget != null) {
                approvedFileBudgetsRef.current.set(
                  path,
                  Math.max(budget, new TextEncoder().encode(file.content).length),
                )
              }
              setPendingUntitledSaveAs(null)
              setWorktreeFiles((current) => {
                const next = new Map(current)
                next.delete(source)
                next.set(path, file)
                return next
              })
              setWorktreeDrafts((current) => {
                const next = new Map(current)
                next.delete(source)
                return next
              })
              const pending = pendingTabClose
              if (pending == null) return
              const remainingDirty = pending.dirtyPaths.filter((candidate) => candidate !== source)
              repository.closeRepositoryFiles([path])
              if (remainingDirty.length === 0) {
                repository.closeRepositoryFiles(
                  pending.paths.filter((candidate) => candidate !== source),
                  pending.closeComparison,
                )
                setPendingTabClose(null)
              } else {
                setPendingTabClose({
                  paths: pending.paths.filter((candidate) => candidate !== source),
                  dirtyPaths: remainingDirty,
                  closeComparison: pending.closeComparison,
                })
              }
            }}
          />
        )}
        {pendingFileAction != null && (
          <Confirm
            title={`${pendingFileAction.action === 'delete' ? 'Delete untracked file' : 'Discard changes to'} ${pendingFileAction.path}?`}
            message={
              pendingFileAction.action === 'delete'
                ? 'This permanently deletes the file. This cannot be undone.'
                : 'The file will be restored to its staged version. This cannot be undone.'
            }
            confirmLabel={pendingFileAction.action === 'delete' ? 'Delete file' : 'Discard changes'}
            disabledReason={repository.getActionDisabledReason()}
            onCancel={() => setPendingFileAction(null)}
            onConfirm={async () => {
              const pending = pendingFileAction
              setPendingFileAction(null)
              await repository
                .mutate({ op: pending.action, paths: pending.paths })
                .catch((error: unknown) =>
                  setReviewActionError(error instanceof Error ? error.message : String(error)),
                )
            }}
          />
        )}
      </div>
    </FolderOpenDeadline.Provider>
  )
}

function useIsWorkerPoolReadyOrDisabled(): boolean {
  const workerPool = useWorkerPool()
  const [ready, setReady] = useState(
    () => workerPool == null || workerPool.isInitialized() || !workerPool.isWorkingPool(),
  )
  const readyRef = useRef(ready)
  useEffect(
    () =>
      workerPool?.subscribeToStatChanges((stats) => {
        const next = stats.managerState === 'initialized' || stats.workersFailed
        if (next !== readyRef.current) {
          readyRef.current = next
          setReady(next)
        }
      }),
    [workerPool],
  )
  return ready
}

function ReviewGrid({
  children,
  containerRef,
  sidebarVisible,
}: {
  children: ReactNode
  containerRef: Ref<HTMLDivElement>
  sidebarVisible: boolean
}) {
  const repository = useRepository()
  const connectionUnavailable =
    repository.connectionState === 'reconnecting' ||
    repository.connectionState === 'unreachable' ||
    repository.connectionState === 'session-error'

  return (
    <div
      ref={containerRef}
      role="region"
      aria-label="Review"
      tabIndex={-1}
      aria-busy={connectionUnavailable || undefined}
      data-connection-state={repository.connectionState}
      className={cn(
        connectionUnavailable && 'pointer-events-none grayscale opacity-60',
        "grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden overscroll-contain contain-strict [grid-template-areas:'header''viewer']",
        sidebarVisible
          ? "md:grid-cols-[320px_minmax(0,1fr)] md:[grid-template-areas:'header_header''tree_viewer']"
          : "md:grid-cols-1 md:[grid-template-areas:'header''viewer']",
      )}
    >
      {children}
    </div>
  )
}
