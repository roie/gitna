import { useCallback, useEffect, useState } from 'react'
import { LoadingIndicator, loadingOverlayClass } from '../../../components/ui/loading'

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
    <section className="relative flex h-full min-h-0 flex-col bg-background" aria-label="Media preview">
      <LoadingIndicator
        pending={result == null}
        settled={result === true}
        label="Loading PDF…"
        className={loadingOverlayClass}
      />
      {PDFPreview == null ? (
        result === true && (
          <p role="alert" className="m-auto p-4 text-sm">
            Could not load the PDF preview. Reload to try again.
          </p>
        )
      ) : (
        <PDFPreview path={path} standalone={standalone} onReady={finish} />
      )}
    </section>
  )
}
