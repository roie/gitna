// Modified by Gitna: retain local file/review loading, retry and size-consent states.
import { IconCiWarningFill, IconRefresh } from '@pierre/icons'
import { useLoadingIndicatorVisibility } from '../../components/ui/loading'

import { cn } from '@/lib/cn'
import { Button } from '@/components/ui/button'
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

export function CenteredStatus({
  title,
  message,
  error = false,
  hidden = false,
  className,
  onRetry,
  onOpenAnyway,
}: {
  title: string
  message?: string
  error?: boolean
  hidden?: boolean
  className?: string
  onRetry?: () => void
  onOpenAnyway?: () => void
}) {
  return (
    <div
      className={cn('col-span-full flex min-h-0 items-center justify-center p-6', className)}
      style={{ visibility: hidden ? 'hidden' : undefined }}
    >
      <section
        hidden={hidden}
        role={error ? 'alert' : 'status'}
        aria-live="polite"
        aria-busy={!error || undefined}
        className="w-full max-w-md p-5 text-center"
      >
        {error ? (
          <IconCiWarningFill className="text-muted-foreground mx-auto mb-3 size-5" />
        ) : (
          <IconRefresh
            aria-hidden="true"
            className="text-muted-foreground mx-auto mb-3 size-5 -scale-x-100 animate-spin [animation-direction:reverse]"
          />
        )}
        <h2 className="text-foreground text-sm font-medium">{title}</h2>
        {message != null && (
          <p className="text-muted-foreground mt-1 text-sm text-pretty">{message}</p>
        )}
        {error && (onOpenAnyway != null || onRetry != null) && (
          <Button type="button" className="mbs-4" onClick={onOpenAnyway ?? onRetry}>
            {onOpenAnyway == null ? 'Try again' : 'Open anyway'}
          </Button>
        )}
      </section>
    </div>
  )
}
