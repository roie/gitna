import { useCallback, useEffect, useState } from 'react'
import { LoadingIndicator } from '../../../components/ui/loading'
import { CenteredStatus } from '@/components/ui/centered-status'

let previewModule: typeof import('./pdf-preview') | undefined

export async function loadPDFPreview() {
  return previewModule ??= await import('./pdf-preview')
}

export function DeferredPDFPreview({
  path,
  standalone,
  onReady,
}: {
  path: string
  standalone?: boolean
  onReady?: () => void
}) {
  const [preview, setPreview] = useState(previewModule)
  const [result, setResult] = useState<boolean | null>(null)
  const finish = useCallback((failed: boolean) => {
    setResult(failed)
    onReady?.()
  }, [onReady])
  useEffect(() => {
    if (previewModule != null) setPreview(previewModule)
    else void loadPDFPreview().then(setPreview, () => finish(true))
  }, [finish])
  const PDFPreview = preview?.PDFPreview
  return (
    <section
      className="relative flex h-full min-h-0 flex-col bg-background"
      aria-label="Media preview"
    >
      <LoadingIndicator pending={result == null} settled={result === true}>
        <CenteredStatus
          title="Loading PDF…"
          message="Preparing the PDF preview."
          className="pointer-events-none absolute inset-0 z-10 bg-background"
        />
      </LoadingIndicator>
      {PDFPreview == null ? (
        result === true && (
          <CenteredStatus
            title="Couldn’t load the PDF preview"
            message="Reload to try again."
            error
            className="flex-1"
            onRetry={() => window.location.reload()}
          />
        )
      ) : (
        <PDFPreview path={path} standalone={standalone} onReady={finish} />
      )}
    </section>
  )
}
