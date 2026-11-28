// Modified by Gitna: compose the standalone entry, native providers and local sessions.
import { createRoot } from 'react-dom/client'

import { App } from './app/app'
import { FIRST_OPEN_LOADING_DELAY_MS } from './components/ui/loading'
import { DeferredPDFPreview } from './features/viewer/preview/deferred-pdf-preview'
import { Theme, themeLoaded } from './lib/theme/theme-root'
import { startPreferenceSync } from './lib/preferences'
import { createFolderRepository } from './repository/repository-provider'

const pdfPath = new URLSearchParams(window.location.search).get('pdf')
import './styles/fonts.css'
import '@pierre/words/styles.css'
import './styles/globals.css'

const root = document.getElementById('root')
if (root == null) throw new Error('Missing Gitna React root')
root.className = 'flex h-dvh min-h-0 flex-col'
startPreferenceSync()
async function mountApp(root: HTMLElement): Promise<void> {
  if (pdfPath != null) {
    await themeLoaded()
    createRoot(root).render(
      <Theme>
        <DeferredPDFPreview path={pdfPath} standalone />
      </Theme>,
    )
    return
  }

  const location = new URL(window.location.href)
  const openPath = location.searchParams.get('open')
  if (openPath != null) {
    location.searchParams.delete('open')
    window.history.replaceState(window.history.state, '', location)
  }
  const folderURL =
    (window.history.state?.gitnaFolderURL as string | undefined) ?? window.location.href
  const prepared = createFolderRepository(folderURL)
  const initialRefresh = prepared.refreshCurrentFolder()
  if (openPath != null) {
    void initialRefresh
      .then(() => prepared.openRepositoryFile(openPath))
      .catch((error: unknown) => console.error(`Could not open ${openPath}`, error))
  }
  const disconnect = prepared.connectEvents()
  try {
    const [{ Workbench }] = await Promise.all([import('./app/workbench'), themeLoaded()])
    const deadline = Number(document.documentElement.dataset.folderOpenDeadline)
    const openedAt = Number.isFinite(deadline) ? deadline - FIRST_OPEN_LOADING_DELAY_MS : 0
    createRoot(root).render(
      <App
        Workbench={Workbench}
        initialDestination={{
          folderURL,
          folderPath: window.history.state?.gitnaFolderPath,
          openedAt,
          firstOpen: true,
          prepared,
          disconnect,
        }}
      />,
    )
  } catch (error) {
    disconnect()
    throw error
  }
}

void mountApp(root).catch((error: unknown) => {
  console.error('Could not load Gitna', error)
  const loading = document.querySelector('[data-startup-loading]')
  loading?.setAttribute('aria-busy', 'false')
  const status = document.getElementById('startup-status')
  if (status != null) {
    status.setAttribute('role', 'alert')
    status.textContent = 'Could not load Gitna. Reload to try again.'
  }
  document.querySelector('.startup-spinner')?.remove()
  document.getElementById('startup-retry')?.removeAttribute('hidden')
})
