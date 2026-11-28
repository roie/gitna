const root = document.documentElement
try {
  const storedDeadline = sessionStorage.getItem('gitna:folder-open-deadline')
  if (storedDeadline != null) {
    sessionStorage.removeItem('gitna:folder-open-deadline')
    const deadline = Number(storedDeadline) - performance.timeOrigin
    if (Number.isFinite(deadline)) {
      root.dataset.folderOpenDeadline = String(deadline)
      root.style.setProperty('--startup-loading-delay', `${Math.max(0, deadline - performance.now())}ms`)
    }
  }
} catch {}
const standalonePDF = new URLSearchParams(location.search).has('pdf')
const workbenchModule = document.querySelector('meta[name="gitna-workbench-module"]')
if (!standalonePDF && workbenchModule != null) {
  const preload = document.createElement('link')
  preload.rel = 'modulepreload'
  preload.href = workbenchModule.content
  preload.crossOrigin = 'anonymous'
  document.head.append(preload)
}

try {
  const cached = JSON.parse(localStorage.getItem('diffshub-theme-tokens') ?? 'null')
  if (cached != null && typeof cached === 'object') {
    for (const [name, cssValue] of Object.entries(cached)) {
      if (typeof cssValue !== 'string') continue
      if (name === 'color-scheme') root.style.colorScheme = cssValue
      // shortcut: drop once old caches are gone.
      else root.style.setProperty(name.replace(/^--diffshub-/, '--gitna-'), cssValue)
    }
  }
} catch {}

try {
  const saved = localStorage.getItem('theme')
  const dark =
    saved === 'dark' || (saved !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)
  root.classList.toggle('dark', dark)
  root.classList.toggle('light', !dark)
} catch {
  root.classList.toggle('dark', matchMedia('(prefers-color-scheme: dark)').matches)
}

const startupHeadingObserver = new MutationObserver(() => {
  const heading = document.getElementById('startup-title')
  if (heading == null) return
  startupHeadingObserver.disconnect()
  if (standalonePDF) {
    heading.textContent = 'Opening preview'
  } else {
    try {
      const name = decodeURIComponent(
        location.pathname.split('/').filter(Boolean).at(-1) ?? 'folder',
      )
      heading.textContent = `Opening ${name}`
      heading.title = heading.textContent
    } catch {
      heading.textContent = 'Opening folder'
    }
  }
})
startupHeadingObserver.observe(document.documentElement, { childList: true, subtree: true })
