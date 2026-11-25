// Modified by Gitna: retain local file/review loading, retry and size-consent states.
import { CenteredStatus } from '@/components/ui/centered-status'
import { useLoadingIndicatorVisibility } from '@/components/ui/loading'
import type { ViewerLoadState } from '@/lib/review-types'

interface ReviewStatusProps {
  deadline?: number
  operation?: unknown
  contentKind?: 'diff' | 'file'
  errorMessage: string | null
  suppressError?: boolean
  onRetry?: () => void
  onOpenAnyway?: () => void
  state: ViewerLoadState
}

export function ReviewStatus({
  operation,
  deadline,
  contentKind = 'diff',
  errorMessage,
  onRetry,
  onOpenAnyway,
  suppressError = false,
  state,
}: ReviewStatusProps) {
  const isError = state === 'error'
  const loadingVisible = useLoadingIndicatorVisibility(!isError, operation, undefined, isError, deadline)
  if (isError && suppressError) return null
  const fileContent = contentKind === 'file'
  const title = isError
    ? onOpenAnyway != null
      ? 'Open large file?'
      : fileContent
        ? 'Couldn’t open file'
        : 'Couldn’t load diff'
    : state === 'parsing'
      ? fileContent
        ? 'Preparing file'
        : 'Preparing diff'
      : state === 'fetching'
        ? fileContent
          ? 'Opening file'
          : 'Fetching diff'
        : fileContent
          ? 'Opening file'
          : 'Streaming diff'

  const message = isError
    ? (errorMessage ??
      (fileContent
        ? 'Failed to open the file, please try again.'
        : 'Failed to fetch the diff, please try again.'))
    : fileContent
      ? 'Reading the file from the local folder…'
      : state === 'parsing'
        ? 'Parsing the patch and building the file tree…'
        : state === 'fetching'
          ? 'Fetching the patch from the local repository…'
          : 'Reading the patch and showing files as they arrive…'

  return (
    <CenteredStatus
      title={title}
      message={message}
      error={isError}
      hidden={!isError && !loadingVisible}
      onRetry={onRetry}
      onOpenAnyway={onOpenAnyway}
    />
  )
}
