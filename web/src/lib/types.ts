export type ChangeKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'ignored'
  | 'conflicted'

export type RefKind = 'head' | 'local-branch' | 'remote-branch' | 'tag'

export interface CommitRef {
  name: string
  kind: RefKind
}

export interface GraphCommit {
  oid: string
  parents: string[]
  subject: string
  authorName: string
  authorTime: string
  refs: CommitRef[]
  branches?: string[]
}

export interface GraphPage {
  commits: GraphCommit[]
  hasMore: boolean
  tip: string
  generation: number
}

export interface GraphCount {
  tip: string
  generation: number
  total: number
}

export interface CommitFile {
  path: string
  oldPath?: string
  kind: ChangeKind
}

export interface CommitStats {
  files: number
  additions: number
  deletions: number
  binaryFiles: number
}

export interface CommitFiles {
  subject?: string
  files: CommitFile[]
  stats?: CommitStats
}

export type ChangeScope = 'unstaged' | 'staged'

export type DiffScope = ChangeScope | 'commit' | 'compare'

export interface FileChange {
  path: string
  oldPath?: string
  kind: ChangeKind
  scope: ChangeScope
  staged: boolean
  conflicted: boolean
}

export interface ImageContent {
  mime: 'image/gif' | 'image/jpeg' | 'image/png' | 'image/webp'
  data: string
  size: number
}

export interface FileVersion {
  path: string
  language?: string
  content: string
  image?: ImageContent
}

export interface FileDiff {
  before: FileVersion
  after: FileVersion
  binary: boolean
  tooLarge: boolean
  patch?: string
  patchId?: string
}

export interface ReviewIdentity {
  scope: DiffScope
  commit?: string
  from?: string
  to?: string
  /** Commit IDs each side was read from; absent for the index, the worktree, or a missing parent. */
  before?: string
  after?: string
}

export interface ReviewSupplement {
  path: string
  kind: ChangeKind
  diff: FileDiff
}

export interface ReviewResponse {
  generation: number
  identity: ReviewIdentity
  patch: string
  supplements: ReviewSupplement[]
  nextCursor?: string
}

export interface RepositoryFiles {
  generation: number
  paths: string[]
  ignoredPaths?: string[]
  truncated: boolean
  nextCursor?: string
}

export interface RepositoryFileCount {
  generation: number
  total: number
}

export interface DirectoryEntry {
  kind: 'directory' | 'file'
  name: string
  path: string
  hasChildren?: boolean
  ignored?: boolean
}

export interface DirectoryEntries {
  generation: number
  directory: string
  entries: DirectoryEntry[]
  truncated: boolean
  nextCursor?: string
  watchCoverage?: 'complete' | 'partial'
}

export interface FileSearchResult {
  duplicateName: boolean
  matchIndices?: number[]
  name: string
  parent: string
  path: string
}

export interface FileSearchResults {
  generation: number
  results: FileSearchResult[]
  complete: boolean
}

export interface ContentSearchMatch {
  line: number
  column: number
  length: number
  excerpt: string
  matchStart: number
  matchEnd: number
}

export interface ContentSearchFile {
  path: string
  matches: ContentSearchMatch[]
}

export interface ContentSearchResults {
  generation: number
  results: ContentSearchFile[]
  complete: boolean
  truncated: boolean
}

export interface Folder {
  path: string
  name: string
  repository: boolean
  lastOpened: string
}

export interface FolderCatalog {
  current: Folder
  recent: Folder[]
}

export interface OpenFolderResult {
  root: string
  href: string
}

export interface WorktreeFile {
  path: string
  content: string
  hash: string
}

export interface EditorBaseline {
  path: string
  oid?: string
  present: boolean
  content: string
  binary: boolean
  tooLarge: boolean
}

export interface FileBlame {
  contentHash?: string
  headOid?: string
  path: string
  generation: number
  commits: Record<string, { author: string; authoredAt?: string; summary: string }>
  ranges: { start: number; count: number; oid: string; commitPath?: string }[]
}

export interface LineHistory {
  path: string
  commitPath?: string
  line: number
  generation: number
  oid?: string
  shortOid?: string
  author?: string
  authoredAt?: string
  summary?: string
  uncommitted: boolean
}

export interface RepoSnapshot {
  appVersion: string
  repository: boolean
  root: string
  headOid?: string
  headBranch?: string
  upstream?: string
  ahead: number
  behind: number
  operation: string
  staged: FileChange[]
  unstaged: FileChange[]
  conflicts?: ConflictEntry[]
  indexRevision?: number
  generation: number
}

export interface Branch {
  name: string
  oid: string
  current: boolean
  remote: boolean
  upstream?: string
  ahead: number
  behind: number
}

export interface StashEntry {
  ref: string
  oid: string
  message: string
  branch: string
}

export interface Tag {
  name: string
  oid: string
  annotated: boolean
}

export interface ConflictEntry {
  path: string
  baseOid: string
  oursOid: string
  theirsOid: string
  mode?: string
  canResolveBoth?: boolean
}
