import { IconCiWarningFill, IconRefresh } from '@pierre/icons'
import { cn } from '@/lib/cn'
import { Button } from '@/components/ui/button'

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
