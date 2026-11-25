import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { useStableCallback } from '@pierre/diffs/react'
import { useMarkdownTheme } from '../../../lib/theme/markdown-theme'
import { renderMarkdownPreview, resolveRepositoryPath } from './render-markdown'
import { CenteredStatus } from '@/components/ui/centered-status'

export type MarkdownViewMode = 'editor' | 'preview' | 'split'

interface MarkdownPreviewProps {
  path: string
  value: string | null
  active?: boolean
  error?: string | null
  onOpenPath: (path: string) => void
  onScroll?: (element: HTMLElement) => void
  scrollRef?: (element: HTMLElement | null) => void
  onRendered: (path: string, value: string | null, failed: boolean) => void
}

const MAX_MARKDOWN_BYTES = 512 * 1024

export function MarkdownPreview({
  path,
  value,
  active = true,
  error,
  onOpenPath,
  onScroll,
  scrollRef,
  onRendered,
}: MarkdownPreviewProps) {
  const openPath = useStableCallback(onOpenPath)
  const debouncedValue = useDebouncedValue(value, active)
  const tooLarge = useMemo(
    () => new TextEncoder().encode(value ?? '').byteLength > MAX_MARKDOWN_BYTES,
    [value],
  )
  const theme = useMarkdownTheme()
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const [rendered, setRendered] = useState<{ value: string | null; error: string | null }>({
    value: null,
    error: null,
  })
  const enabled = active && value != null && !tooLarge && error == null
  useLayoutEffect(() => {
    if (active && (tooLarge || error != null)) onRendered(path, value, true)
  }, [active, error, onRendered, path, tooLarge, value])
  useLayoutEffect(() => {
    if (!enabled || container == null || theme == null) return
    try {
      patchChildren(container, renderMarkdownPreview(debouncedValue, path, theme))
      setRendered({ value: debouncedValue, error: null })
      onRendered(path, debouncedValue, false)
    } catch (renderError) {
      onRendered(path, debouncedValue, true)
      container.replaceChildren()
      setRendered({
        value: debouncedValue,
        error: renderError instanceof Error ? renderError.message : String(renderError),
      })
    }
  }, [enabled, container, debouncedValue, onRendered, path, theme])
  const rendering = rendered.value !== value

  const onClick = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as Element
    const copy = target.closest('[data-code-action="copy"]')
    if (copy != null) {
      const code = copy.closest('[data-markdown="code-block"]')?.querySelector('code')?.textContent
      if (code != null) {
        void navigator.clipboard.writeText(code).then(() => {
          copy.textContent = 'Copied'
          window.setTimeout(() => (copy.textContent = 'Copy'), 2000)
        })
      }
      return
    }
    const href = target.closest('a')?.getAttribute('href')
    if (href == null) return
    const localPath = resolveRepositoryPath(href, path)
    if (localPath != null) {
      event.preventDefault()
      openPath(localPath)
    }
  }

  return (
    <section
      className="relative flex h-full min-h-0 flex-col bg-background"
      aria-label="Markdown preview"
    >
      {error == null ? (
        value == null ? null : tooLarge ? (
          <CenteredStatus
            title="Markdown preview is limited to 512 KiB."
            message="Open the file in the editor to continue working."
            error
            className="flex-1"
          />
        ) : rendered.error != null ? (
          <CenteredStatus
            title="Unable to render this Markdown file"
            message={rendered.error}
            error
            className="pointer-events-none absolute inset-0 bg-background"
          />
        ) : null
      ) : (
        <CenteredStatus
          title="Unable to load this Markdown file"
          message={error}
          error
          className="flex-1"
        />
      )}
      {value != null && !tooLarge && error == null && (
        <article
          ref={scrollRef}
          tabIndex={0}
          aria-label="Rendered Markdown"
          aria-busy={rendering}
          onScroll={(event) => onScroll?.(event.currentTarget)}
          onClick={onClick}
          className="markdown-preview cv-scrollbar min-h-0 flex-1 overflow-auto overscroll-contain px-4 py-5 text-sm sm:px-6"
        >
          <div className="mx-auto w-full max-w-3xl">
            <div ref={setContainer} data-markdown="root" />
          </div>
        </article>
      )}
    </section>
  )
}

function patchChildren(container: Element, next: DocumentFragment) {
  const nodes = [...next.childNodes]
  nodes.forEach((node, index) => {
    const current = container.childNodes[index]
    if (current == null) container.append(node)
    else if (!current.isEqualNode(node)) current.replaceWith(node)
  })
  while (container.childNodes.length > nodes.length) container.lastChild?.remove()
}

function useDebouncedValue(value: string | null, active: boolean): string {
  const [state, setState] = useState(value ?? '')
  const wasActive = useRef(active)
  useLayoutEffect(() => {
    // Reopening must paint the current revision, not a hidden stale preview.
    if (active && !wasActive.current) setState(value ?? '')
    wasActive.current = active
  }, [active, value])
  useEffect(() => {
    if (!active) return
    const timer = window.setTimeout(() => setState(value ?? ''), 120)
    return () => window.clearTimeout(timer)
  }, [value, active])
  return state
}
