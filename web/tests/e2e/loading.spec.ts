import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Page, Route } from '@playwright/test'
import { expect, test } from './fixtures.js'
import { pdfFixture } from './pdf-fixture.js'

test.use({ channel: 'chromium' })

async function openFile(page: Page, path: string, timed = false) {
  await page.getByRole('button', { name: 'Open command palette' }).click()
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: 'Search files and commands' }).fill(path)
  const option = palette.getByRole('option').filter({ hasText: path }).first()
  await expect(option).toBeVisible()
  if (timed) await pause(page)
  await option.click()
  if (timed) await page.clock.runFor(0)
}

async function hold(page: Page, pattern: string, method = 'GET') {
  let received!: (route: Route) => void
  let release!: () => void
  let requested = false
  const request = new Promise<Route>((resolve) => {
    received = resolve
  })
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(pattern, async (route) => {
    if (route.request().method() !== method) return route.continue()
    if (requested) {
      await waiting
      return route.continue().catch(() => undefined)
    }
    requested = true
    received(route)
    await waiting
  })
  return { request, release, isRequested: () => requested }
}

for (const pane of [
  {
    request: 'directory?*',
    disclosure: 'repository',
    status: 'Loading files…',
    empty: 'No repository files',
  },
  { request: 'graph?*', disclosure: 'graph', status: 'Loading graph…', empty: 'No commits' },
  { request: 'review?*', status: 'Fetching diff', empty: /Working tree clean|No differences/ },
]) {
  test(`${pane.status} does not show an empty result before the first response`, async ({
    page,
    app,
  }) => {
    const pending = await hold(page, `**/api/v1/${pane.request}`)
    try {
      await page.goto(app.url)
      const route = await pending.request
      if (pane.disclosure != null) {
        const toggle = page.locator(`button[data-section="${pane.disclosure}"]`)
        if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
      }
      const empty = page.getByText(pane.empty, { exact: true })
      const status = page.getByRole('heading', { name: pane.status, exact: true })
      await expect(empty).toHaveCount(0)
      await expect(status).toBeVisible()
      await expect(empty).toHaveCount(0)
      const response = page.waitForResponse(`**/api/v1/${pane.request}`)
      await route.continue()
      pending.release()
      expect((await response).ok()).toBe(true)
      await expect(status).toBeHidden()
    } finally {
      pending.release()
    }
  })
}

test('a folder snapshot failure can retry the folder load', async ({ page, app }) => {
  const snapshot = '**/api/v1/snapshot'
  const pending = await hold(page, snapshot)
  try {
    await page.goto(app.url)
    const route = await pending.request
    const path = page.getByRole('combobox', { name: 'Folder path', includeHidden: true })
    await expect(path).toHaveValue(app.repo)
    await route.fulfill({ status: 500, json: { error: 'Snapshot unavailable' } })
    pending.release()
    await page.unroute(snapshot)
    const error = page.getByRole('alert').filter({ hasText: 'Couldn’t load folder' })
    await expect(error).toContainText('Snapshot unavailable')
    const retried = page.waitForResponse(snapshot)
    await error.getByRole('button', { name: 'Try again' }).click()
    expect((await retried).ok()).toBe(true)
    await expect(error).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Review', exact: true })).toBeVisible()
  } finally {
    pending.release()
  }
})

async function switchAway(page: Page, repo: string) {
  const dest = join(dirname(repo), 'deadline-source')
  mkdirSync(dest)
  const input = page.getByRole('combobox', { name: 'Folder path' })
  await input.fill(dest)
  await input.press('Enter')
  await expect(page).toHaveURL(/deadline-source\/$/)
}

test('Back shows one opening status until the snapshot and Graph are read', async ({
  page,
  app,
}) => {
  await page.goto(app.url)
  const path = page.getByRole('combobox', { name: 'Folder path' })
  await expect(path).toHaveValue(app.repo)
  await switchAway(page, app.repo)
  const snapshot = await hold(page, new URL('api/v1/snapshot', app.url).href)
  const graph = await hold(page, `${new URL('api/v1/graph', app.url).href}?*`)
  const opening = page.locator('[data-folder-loading]')
  const folderStatus = page.getByRole('heading', { name: 'Loading repository…' })
  const graphStatus = page.getByRole('heading', { name: 'Loading graph…' })
  try {
    await pause(page)
    await page.goBack()
    const route = await snapshot.request
    await page.clock.runFor(799)
    await expect(opening).toHaveCount(0)
    await expect(page).toHaveTitle('deadline-source - Gitna')
    await page.clock.runFor(2)
    await expect(
      opening.getByRole('heading', { name: `Opening ${basename(app.repo)}` }),
    ).toBeVisible()
    await route.continue()
    snapshot.release()
    const graphRoute = await graph.request
    await page.clock.runFor(1_000)
    await expect(opening).toBeVisible()
    await expect(page).toHaveTitle('deadline-source - Gitna')
    await graphRoute.continue()
    graph.release()
    await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
    await expect(path).toHaveValue(app.repo)
    await expect(folderStatus).toHaveCount(0)
    await expect(graphStatus).toHaveCount(0)
    await page.clock.runFor(400)
    await expect(opening).toHaveCount(0)
  } finally {
    snapshot.release()
    graph.release()
  }
})

test('the current view rejects actions while the destination is read', async ({ page, app }) => {
  const destination = join(dirname(app.repo), 'stage-destination')
  mkdirSync(destination)
  await page.goto(app.url)
  const input = page.getByRole('combobox', { name: 'Folder path' })
  const stage = page.getByRole('button', { name: 'Stage file modified.txt', exact: true })
  await stage.hover()
  const box = await stage.boundingBox()
  expect(box).not.toBeNull()
  const snapshot = await hold(page, '**/stage-destination/api/v1/snapshot')
  const operations: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/api/v1/operations')) operations.push(request.url())
  })
  try {
    await input.fill(destination)
    await input.press('Enter')
    const route = await snapshot.request
    await expect(page).toHaveURL(app.url)
    await expect(stage).toBeVisible()
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.keyboard.press('Control+s')
    await route.continue()
    snapshot.release()
    await expect(page).toHaveURL(/stage-destination\/$/)
    expect(operations).toEqual([])
  } finally {
    snapshot.release()
  }
})

test('Back and Forward keep the current view until the destination is read', async ({
  page,
  app,
}) => {
  const destination = join(dirname(app.repo), 'history-destination')
  mkdirSync(destination)
  await page.goto(app.url)
  const input = page.getByRole('combobox', { name: 'Folder path' })
  await input.fill(destination)
  await input.press('Enter')
  await expect(page).toHaveTitle('history-destination - Gitna')
  const destinationURL = page.url()
  await page.goBack()
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
  const stage = page.getByRole('button', { name: 'Stage file modified.txt', exact: true })
  await stage.hover()
  const box = await stage.boundingBox()
  expect(box).not.toBeNull()
  const snapshot = await hold(page, '**/history-destination/api/v1/snapshot')
  const operations: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/api/v1/operations')) operations.push(request.url())
  })
  try {
    await page.goForward()
    const route = await snapshot.request
    await expect(page).toHaveURL(destinationURL)
    await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
    await expect(stage).toBeVisible()
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.keyboard.press('Control+s')
    await page.goBack()
    await expect(page).toHaveURL(app.url)
    await route.continue()
    snapshot.release()
    await page.unroute('**/history-destination/api/v1/snapshot')
    await page.waitForTimeout(300)
    await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
    await expect(page.locator('[data-folder-loading]')).toHaveCount(0)
    expect(operations).toEqual([])
    await page.goForward()
    await expect(page).toHaveURL(destinationURL)
    await expect(page).toHaveTitle('history-destination - Gitna')
  } finally {
    snapshot.release()
  }
})

test('validation locks editing and mutations but Back to Home cancels the switch', async ({
  page,
  app,
}) => {
  const dest = join(dirname(app.repo), 'validation-destination')
  mkdirSync(dest)
  await page.goto(app.url)
  await page.getByRole('button', { name: 'Open Gitna Home' }).click()
  const home = page.url()
  await page.getByRole('button', { name: /^Back to / }).click()
  await openFile(page, 'modified.txt')
  const editor = page.getByRole('textbox', { name: 'modified.txt', exact: true })
  const pending = await hold(page, '**/api/v1/folder', 'POST')
  const mutations: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/api/v1/operations'))
      mutations.push(request.url())
  })
  try {
    const input = page.getByRole('combobox', { name: 'Folder path' })
    await input.fill(dest)
    await input.press('Enter')
    const request = await pending.request
    expect(page.url()).not.toBe(home)
    const lockedEditor = page.getByRole('textbox', {
      name: 'modified.txt',
      exact: true,
      includeHidden: true,
    })
    await expect
      .poll(() =>
        lockedEditor.evaluate((element) => {
          let current: Element | null = element
          while (current != null) {
            if (current.closest('[inert]') != null) return true
            const root = current.getRootNode()
            current = root instanceof ShadowRoot ? root.host : null
          }
          return false
        }),
      )
      .toBe(true)
    await page.keyboard.insertText('must not enter editor')
    await page.keyboard.press('Control+s')
    expect(mutations).toEqual([])
    await expect(page.getByRole('button', { name: 'Open Gitna Home' })).toBeEnabled()
    await page.goBack()
    await expect(page).toHaveURL(home)
    await request.continue().catch(() => undefined)
    pending.release()
    await page.getByRole('button', { name: /^Back to / }).click()
    await expect(editor).toBeVisible()
    await expect(editor).not.toContainText('must not enter editor')
    await expect(input).toHaveValue(app.repo)
  } finally {
    pending.release()
  }
})

test('typing in the folder path during a pending switch survives the swap', async ({
  page,
  app,
}) => {
  const dest = join(dirname(app.repo), 'focus-before-snapshot')
  mkdirSync(dest)
  await page.goto(app.url)
  const input = page.getByRole('combobox', { name: 'Folder path' })
  await expect(input).toHaveValue(app.repo)
  const pending = await hold(page, '**/focus-before-snapshot/api/v1/snapshot')
  try {
    await input.fill(dest)
    await input.press('Enter')
    const route = await pending.request
    await expect(input).toHaveValue(dest)
    await input.press('End')
    await input.pressSequentially('/typed')
    await route.continue()
    pending.release()
    await expect.poll(() => page.url()).toContain('focus-before-snapshot')
    await expect(page.getByRole('button', { name: 'Refresh Explorer' })).toBeEnabled()
    await expect(input).toBeFocused()
    await input.pressSequentially('/more')
    await expect(input).toHaveValue(`${dest}/typed/more`)
  } finally {
    pending.release()
  }
})

test('three rapid switches accept only the newest folder and ignore the old refresh', async ({
  page,
  app,
}) => {
  const folders = ['rapid-a', 'rapid-b', 'rapid-c'].map((name) => join(dirname(app.repo), name))
  for (const folder of folders) {
    mkdirSync(folder)
    writeFileSync(join(folder, `${folder.at(-1)}-only.txt`), 'destination\n')
  }
  await page.goto(app.url)
  const refresh = page.getByRole('button', { name: 'Refresh Graph' })
  await expect(refresh).toBeEnabled()
  const graph = await hold(page, '**/api/v1/graph?*')
  const validations = new Map<string, Route>()
  let releaseValidation!: () => void
  const waiting = new Promise<void>((resolve) => {
    releaseValidation = resolve
  })
  await page.route('**/api/v1/folder', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    validations.set(route.request().postDataJSON().path, route)
    await waiting
  })
  try {
    await refresh.click()
    const oldGraph = await graph.request
    await pause(page)
    const input = page.getByRole('combobox', { name: 'Folder path' })
    const requests = folders.map((folder) =>
      page.waitForRequest(
        (request) =>
          request.url().endsWith('/api/v1/folder') && request.postDataJSON()?.path === folder,
      ),
    )
    for (const [index, folder] of folders.entries()) {
      await input.fill(folder)
      await input.press('Enter')
      await requests[index]
      await page.clock.runFor(30)
    }
    await expect.poll(() => validations.size).toBe(3)
    const newest = folders[2]!
    await validations.get(newest)!.continue()
    await expect(page).toHaveURL(/rapid-c\/$/)
    await expect(input).toHaveValue(newest)
    await validations
      .get(folders[0]!)!
      .continue()
      .catch(() => undefined)
    await validations
      .get(folders[1]!)!
      .continue()
      .catch(() => undefined)
    await oldGraph.continue().catch(() => undefined)
    graph.release()
    await expect(page).toHaveTitle('rapid-c - Gitna')
    const explorer = page.locator('button[data-section="repository"]')
    if ((await explorer.getAttribute('aria-expanded')) === 'false') await explorer.click()
    await page.clock.runFor(100)
    await expect(page.getByRole('treeitem', { name: 'c-only.txt' })).toBeVisible()
    await expect(page.getByRole('treeitem', { name: /[ab]-only\.txt|modified\.txt/ })).toHaveCount(
      0,
    )
  } finally {
    graph.release()
    releaseValidation()
  }
})

async function pause(page: Page) {
  const time = new Date()
  await page.clock.install({ time })
  await page.clock.pauseAt(new Date(time.getTime() + 1000))
}

test('Explorer refresh runs while a background file load is pending', async ({ page, app }) => {
  const count = await hold(page, '**/api/v1/files/count?*')
  try {
    await page.goto(app.url)
    await count.request
    const refreshed = page.waitForRequest('**/api/v1/files/search?*refresh=*')
    await page.getByRole('button', { name: 'Refresh Explorer' }).click()
    await refreshed
  } finally {
    count.release()
  }
})

for (const delay of [80, 201]) {
  test(`entry submission delays its busy label (${delay} ms)`, async ({ page, app }) => {
    const pending = await hold(page, '**/api/v1/worktree/entry', 'POST')
    try {
      await page.goto(app.url)
      await page.getByRole('button', { name: 'Explorer actions' }).click()
      await page.getByRole('menuitem', { name: 'New Folder' }).click()
      const dialog = page.getByRole('dialog', { name: 'New folder' })
      await dialog.getByRole('textbox').fill('notes')
      await pause(page)
      await dialog.getByRole('button', { name: 'Create' }).click()
      const route = await pending.request
      await expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled()
      await page.clock.runFor(Math.min(199, delay))
      await expect(dialog.getByText('Working…')).toHaveCount(0)
      if (delay > 200) {
        await page.clock.runFor(2)
        await expect(dialog.getByText('Working…')).toBeVisible()
      }
      await route.continue()
      pending.release()
      await expect(page.getByRole('dialog', { name: 'New file' })).toBeVisible()
      await expect(page.getByText('Working…')).toHaveCount(0)
    } finally {
      pending.release()
    }
  })
}

for (const slow of [false, true]) {
  test(`operation modal delays its loading status (slow: ${slow})`, async ({ page, app }) => {
    await page.goto(app.url)
    const pending = await hold(page, '**/api/v1/stashes')
    try {
      await page.getByRole('button', { name: 'More actions', exact: true }).click()
      await pause(page)
      await page.getByRole('menuitem', { name: 'Stashes…' }).click()
      const dialog = page.getByRole('dialog', { name: 'Stashes', exact: true })
      const status = dialog.getByText('Loading… Previous results may remain visible.')
      const route = await pending.request
      await page.clock.runFor(slow ? 199 : 80)
      await expect(status).toHaveCount(0)
      if (slow) {
        await page.clock.runFor(2)
        await expect(status).toBeVisible()
      }
      await route.continue()
      pending.release()
      await dialog.getByRole('button', { name: 'Close dialog' }).click()
      await expect(dialog).toHaveCount(0)
    } finally {
      pending.release()
    }
  })

  test(`Explorer refresh includes the search-index reset (slow: ${slow})`, async ({
    page,
    app,
  }) => {
    await page.goto(app.url)
    const trigger = page.getByRole('button', { name: 'Refresh Explorer' })
    await expect(trigger).toBeEnabled()
    const pending = await hold(page, '**/api/v1/files/search?*refresh=*')
    try {
      await pause(page)
      await trigger.click()
      const route = await pending.request
      const button = page.getByRole('button', { name: 'Refreshing Explorer' })
      const spinner = button.locator('.animate-spin')
      await expect(button).toBeDisabled()
      await page.clock.runFor(slow ? 199 : 80)
      await expect(spinner).toHaveCount(0)
      if (slow) {
        await page.clock.runFor(2)
        await expect(spinner).toBeVisible()
      }
      await route.continue()
      pending.release()
      await expect(trigger).toBeEnabled()
      await expect(trigger.locator('.animate-spin')).toHaveCount(slow ? 1 : 0)
      await page.clock.runFor(400)
      await expect(trigger.locator('.animate-spin')).toHaveCount(0)
    } finally {
      pending.release()
    }
  })

  test(`agent check delays its button label and shows failures immediately (slow: ${slow})`, async ({
    page,
    app,
  }) => {
    await page.goto(app.url)
    await page.getByRole('button', { name: 'Display settings' }).click()
    await page.getByRole('switch', { name: 'Conversations' }).click()
    await page.keyboard.press('Escape')
    await page.locator('[data-section="conversations"]').click()
    await page.getByRole('button', { name: 'Agents', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Add agent…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add agent' })
    await dialog.getByRole('button', { name: /^Agent / }).click()
    await page.getByRole('menuitemcheckbox', { name: 'Custom', exact: true }).click()
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Example agent')
    await dialog.getByRole('textbox', { name: 'Command', exact: true }).fill('example-agent')
    const button = dialog.getByRole('button', { name: 'Add agent', exact: true })
    await button.scrollIntoViewIfNeeded()
    const pending = await hold(page, '**/api/v1/conversations/agents', 'POST')
    try {
      await pause(page)
      await button.click()
      const route = await pending.request
      await expect(button).toBeDisabled()
      const label = dialog.getByText('Checking agent…')
      await page.clock.runFor(slow ? 199 : 80)
      await expect(label).toHaveCount(0)
      if (slow) {
        await page.clock.runFor(2)
        await expect(label).toBeVisible()
      }
      await route.fulfill({ status: 500, json: { error: 'Example agent check failed' } })
      pending.release()
      await expect(page.getByText('Example agent check failed', { exact: true })).toBeVisible()
      await expect(label).toHaveCount(0)
    } finally {
      pending.release()
    }
  })
}

for (const delay of [80, 199, 201, 1200]) {
  test(`file content is immediate and loading follows the 200 ms threshold (${delay} ms)`, async ({
    page,
    app,
  }) => {
    writeFileSync(join(app.repo, 'pending.txt'), 'Ready without a minimum loading duration\n')
    await page.goto(app.url)
    await expect(page.getByRole('button', { name: 'Open command palette' })).toBeEnabled()
    const pending = await hold(page, '**/api/v1/worktree/file?*path=pending.txt*')
    try {
      await openFile(page, 'pending.txt', true)
      const route = await pending.request
      const status = page.getByRole('status').filter({ hasText: 'Opening file' })
      await expect(status).toHaveCount(0)
      await page.clock.runFor(delay)
      if (delay < 200) await expect(status).toHaveCount(0)
      else await expect(status).toBeVisible()
      await route.fulfill({
        json: {
          path: 'pending.txt',
          content: 'Ready without a minimum loading duration\n',
          hash: 'pending',
        },
      })
      pending.release()
      await expect(
        page.locator('[data-line]').filter({ hasText: 'Ready without a minimum loading duration' }),
      ).toBeVisible()
      await expect(status).toHaveCount(0)
      await page.clock.resume()
      await expect(page.getByRole('textbox', { name: 'pending.txt', exact: true })).toContainText(
        'Ready without a minimum loading duration',
      )
    } finally {
      pending.release()
    }
  })
}

test('opening files from Files keeps fast switches quiet and centers slow feedback', async ({
  page,
  app,
}) => {
  for (const path of ['first.txt', 'fast.txt', 'slow.txt']) {
    writeFileSync(join(app.repo, path), `Contents of ${path}\n`)
  }
  await page.goto(app.url)
  const files = page.locator('button[data-section="repository"]')
  if ((await files.getAttribute('aria-expanded')) === 'false') await files.click()
  const tree = page.locator('#gitna-repository-tree__tree')
  const file = (path: string) => tree.getByRole('treeitem', { name: path, exact: true })
  const content = (path: string) =>
    page.locator('[data-line]').filter({ hasText: `Contents of ${path}` })
  await file('first.txt').click()
  await expect(content('first.txt')).toBeVisible()
  const fast = await hold(page, '**/api/v1/worktree/file?*path=fast.txt*')
  const slow = await hold(page, '**/api/v1/worktree/file?*path=slow.txt*')
  const status = page.getByRole('status').filter({ hasText: 'Opening file' })
  try {
    await pause(page)
    await file('fast.txt').click()
    const fastRoute = await fast.request
    await page.clock.runFor(150)
    await expect(status).toHaveCount(0)
    await fastRoute.continue()
    fast.release()
    await expect(content('fast.txt')).toBeVisible()
    await page.clock.runFor(100)
    await expect(status).toHaveCount(0)

    await file('slow.txt').click()
    const slowRoute = await slow.request
    await page.clock.runFor(199)
    await expect(status).toHaveCount(0)
    await page.clock.runFor(2)
    await expect(status).toHaveCount(1)
    await expect(status).toBeVisible()
    const viewerBox = (await page.locator('.code-view').boundingBox())!
    const statusBox = (await status.boundingBox())!
    expect(statusBox.x + statusBox.width / 2).toBeCloseTo(viewerBox.x + viewerBox.width / 2, 0)
    expect(statusBox.y + statusBox.height / 2).toBeCloseTo(viewerBox.y + viewerBox.height / 2, 0)
    await slowRoute.continue()
    slow.release()
    await expect(content('slow.txt')).toBeVisible()
    await expect(status).toHaveCount(0)
  } finally {
    fast.release()
    slow.release()
  }
})

test('obsolete file loads cannot resurrect an indicator after rapid switching', async ({
  page,
  app,
}) => {
  writeFileSync(join(app.repo, 'pending.txt'), 'Old response\n')
  writeFileSync(join(app.repo, 'ready.txt'), 'Latest response\n')
  await page.goto(app.url)
  const pending = await hold(page, '**/api/v1/worktree/file?*path=pending.txt*')
  try {
    await openFile(page, 'pending.txt')
    const route = await pending.request
    await openFile(page, 'ready.txt')
    const editor = page.getByRole('textbox', { name: 'ready.txt', exact: true })
    await expect(editor).toContainText('Latest response')
    await route
      .fulfill({ json: { path: 'pending.txt', content: 'Old response\n', hash: 'old' } })
      .catch(() => {})
    pending.release()
    await pause(page)
    await page.clock.runFor(1000)
    await expect(editor).toContainText('Latest response')
    await expect(
      page.getByRole('status').filter({ hasText: /Opening file|Preparing file/ }),
    ).toHaveCount(0)
  } finally {
    pending.release()
  }
})

test('file load failures immediately replace visible loading', async ({ page, app }) => {
  writeFileSync(join(app.repo, 'pending.txt'), 'Never returned\n')
  await page.goto(app.url)
  const pending = await hold(page, '**/api/v1/worktree/file?*path=pending.txt*')
  try {
    await openFile(page, 'pending.txt', true)
    const route = await pending.request
    await page.clock.runFor(220)
    await expect(page.getByRole('status').filter({ hasText: 'Opening file' })).toBeVisible()
    await route.fulfill({ status: 500, json: { error: 'Controlled file failure' } })
    pending.release()
    await page.clock.runFor(16)
    await expect(page.getByRole('heading', { name: 'Couldn’t open file' })).toBeVisible()
    await expect(page.getByRole('status').filter({ hasText: 'Opening file' })).toHaveCount(0)
  } finally {
    pending.release()
  }
})

test('PDF navigation delays its visible indicator and cancels when closed', async ({
  page,
  app,
}) => {
  writeFileSync(join(app.repo, 'pending.pdf'), pdfFixture())
  await page.goto(app.url)
  const pending = await hold(page, '**/api/v1/pdf-preview?*', 'POST')
  try {
    await openFile(page, 'pending.pdf', true)
    const route = await pending.request
    const status = page.getByRole('status').filter({ hasText: /^(Loading PDF|Opening file)…/ })
    await page.clock.runFor(150)
    await expect(status).toHaveCount(0)
    await page.clock.runFor(70)
    await expect(status).toBeVisible()
    await page.getByRole('button', { name: 'Close pending.pdf', exact: true }).click()
    await route
      .fulfill({ status: 500, json: { error: 'Obsolete preview failure' } })
      .catch(() => {})
    pending.release()
    await page.clock.runFor(1000)
    await expect(status).toHaveCount(0)
    await expect(page.getByText('Obsolete preview failure', { exact: false })).toHaveCount(0)
  } finally {
    pending.release()
  }
})

test('initial repository requests start before the workbench chunk arrives', async ({
  page,
  app,
}) => {
  const pending = await hold(page, '**/assets/workbench-*.js')
  const snapshots: string[] = []
  const snapshot = page.waitForResponse('**/api/v1/snapshot')
  const directory = page.waitForResponse('**/api/v1/directory?*')
  page.on('request', (request) => {
    if (request.url().endsWith('/api/v1/snapshot')) snapshots.push(request.url())
  })
  try {
    await page.goto(app.url, { waitUntil: 'commit' })
    const route = await pending.request
    await expect(page.locator('link[rel="modulepreload"][href*="/workbench-"]')).toHaveCount(1)
    expect((await snapshot).ok()).toBe(true)
    expect((await directory).ok()).toBe(true)
    await route.continue()
    pending.release()
    await expect(page.getByRole('region', { name: 'Review', exact: true })).toBeVisible()
    expect(snapshots).toHaveLength(1)
  } finally {
    pending.release()
  }
})

test('startup loader waits 200 ms while module delivery is pending and errors bypass the delay', async ({
  page,
  app,
}) => {
  const pending = await hold(page, '**/assets/workbench-*.js')
  try {
    await page.goto(app.url, { waitUntil: 'commit' })
    const route = await pending.request
    const content = page.locator('[data-startup-loading] .startup-content')
    await content.evaluate((element) => {
      const animation = element.getAnimations()[0]!
      animation.pause()
      animation.currentTime = 199
    })
    await expect(content).toBeHidden()
    await content.evaluate((element) => {
      element.getAnimations()[0]!.currentTime = 201
    })
    await expect(content).toBeVisible()
    await content.evaluate((element) => {
      element.getAnimations()[0]!.currentTime = 0
    })
    await route.abort()
    pending.release()
    await expect(page.getByText('Could not load Gitna. Reload to try again.')).toBeVisible()
  } finally {
    pending.release()
  }
})

for (const mode of ['files', 'commits'] as const) {
  test(`${mode} palette resets the indicator deadline for overlapping queries`, async ({
    page,
    app,
  }) => {
    await page.goto(app.url)
    await page.getByRole('button', { name: 'Open command palette' }).click()
    const dialog = page.getByRole('dialog', { name: 'Command palette' })
    const input = dialog.getByRole('combobox', { name: 'Search files and commands' })
    await expect(dialog.getByRole('option').first()).toBeVisible()
    const endpoint = mode === 'files' ? 'files/search' : 'commits/search'
    const first = await hold(page, `**/api/v1/${endpoint}?*q=PendingOne*`)
    const second = await hold(page, `**/api/v1/${endpoint}?*q=PendingTwo*`)
    const prefix = mode === 'commits' ? '#' : ''
    const spinner = dialog.locator('span[role="status"]')
    try {
      await pause(page)
      await input.fill(`${prefix}PendingOne`)
      await page.clock.runFor(199)
      const firstRoute = await first.request
      await expect(spinner).toHaveCount(0)
      await page.clock.runFor(2)
      await expect(spinner).toBeVisible()
      const height = (await dialog.boundingBox())!.height
      await input.fill(`${prefix}PendingTwo`)
      await expect(spinner).toHaveCount(0)
      await page.clock.runFor(199)
      const secondRoute = await second.request
      await expect(spinner).toHaveCount(0)
      await page.clock.runFor(2)
      await expect(spinner).toBeVisible()
      expect((await dialog.boundingBox())!.height).toBe(height)
      await firstRoute
        .fulfill({ status: 500, json: { error: 'Obsolete search error' } })
        .catch(() => {})
      first.release()
      await secondRoute.continue()
      second.release()
      await page.clock.runFor(16)
      await expect(dialog.getByRole('listbox')).toHaveAttribute('aria-busy', 'false')
      await expect(spinner).toBeVisible()
      await page.clock.runFor(400)
      await expect(spinner).toHaveCount(0)
      await expect(dialog.getByText('Obsolete search error')).toHaveCount(0)
      await input.press('Escape')
      await page.clock.runFor(1000)
      await expect(dialog).not.toBeVisible()
    } finally {
      first.release()
      second.release()
    }
  })
}

test('Find in Files after reload centers delayed feedback in the sidebar', async ({
  page,
  app,
}) => {
  await page.goto(app.url)
  const pending = await hold(page, '**/find-in-files-*.js')
  try {
    await page.reload()
    await expect(page.getByRole('button', { name: 'Open command palette' })).toBeVisible()
    await pause(page)
    await page.keyboard.press('Control+Shift+f')
    const route = await pending.request
    const sidebar = page.getByRole('complementary', { name: 'Search', exact: true })
    const status = sidebar.getByRole('status').filter({ hasText: 'Loading search…' })
    await page.clock.runFor(199)
    await expect(status).toHaveCount(0)
    await page.clock.runFor(2)
    await expect(status).toBeVisible()
    const pane = (await sidebar.boundingBox())!
    const indicator = (await status.boundingBox())!
    expect(Math.abs(indicator.x + indicator.width / 2 - (pane.x + pane.width / 2))).toBeLessThan(1)
    expect(Math.abs(indicator.y + indicator.height / 2 - (pane.y + pane.height / 2))).toBeLessThan(
      1,
    )
    await route.continue()
    pending.release()
    await page.clock.resume()
    await expect(sidebar.getByRole('textbox', { name: 'Search files', exact: true })).toBeFocused()
    await expect(status).toHaveCount(0)
  } finally {
    pending.release()
  }
})

test('workspace search delays its label but renders results immediately after cancellation', async ({
  page,
  app,
}) => {
  writeFileSync(join(app.repo, 'search.txt'), 'CurrentNeedle\n')
  await page.goto(app.url)
  await expect(page.getByRole('button', { name: 'Open command palette' })).toBeEnabled()
  await page.keyboard.press('Control+Shift+f')
  const panel = page.getByRole('region', { name: 'Find in Files' })
  const input = panel.getByRole('textbox', { name: 'Search files', exact: true })
  await expect(input).toBeVisible()
  const pending = await hold(page, '**/api/v1/search/content?*q=ObsoleteNeedle*')
  const current = await hold(page, '**/api/v1/search/content?*q=CurrentNeedle*')
  try {
    await pause(page)
    await input.fill('ObsoleteNeedle')
    await page.clock.runFor(199)
    await expect.poll(pending.isRequested).toBe(true)
    const route = await pending.request
    await expect(panel.getByText('Searching…', { exact: true })).toHaveCount(0)
    await page.clock.runFor(2)
    await expect(panel.getByText('Searching…', { exact: true })).toBeVisible()
    await input.fill('CurrentNeedle')
    await expect(panel.getByText('Searching…', { exact: true })).toHaveCount(0)
    await page.clock.runFor(100)
    await (
      await current.request
    ).fulfill({
      json: {
        generation: 1,
        complete: true,
        truncated: false,
        results: [
          {
            path: 'search.txt',
            matches: [
              {
                line: 1,
                column: 1,
                length: 13,
                excerpt: 'CurrentNeedle',
                matchStart: 0,
                matchEnd: 13,
              },
            ],
          },
        ],
      },
    })
    current.release()
    await page.clock.runFor(16)
    await expect(panel.getByText('1 result in 1 file', { exact: true })).toBeVisible()
    await route.fulfill({ status: 500, json: { error: 'Obsolete search error' } }).catch(() => {})
    pending.release()
    await page.clock.runFor(1000)
    await expect(panel.getByText('Searching…', { exact: true })).toHaveCount(0)
    await expect(panel.getByText('Obsolete search error')).toHaveCount(0)
  } finally {
    pending.release()
    current.release()
  }
})

test('the workbench preloads Markdown before PDF without opening either preview', async ({
  page,
  app,
}) => {
  const previews: string[] = []
  page.on('request', (request) => {
    const chunk = new URL(request.url()).pathname.match(
      /\/assets\/(markdown|pdf)-preview-[^/]+\.js$/,
    )
    if (chunk != null) previews.push(chunk[1]!)
  })
  await page.goto(app.url)
  await expect(page.getByRole('region', { name: 'Review', exact: true })).toBeVisible()
  await expect.poll(() => previews).toEqual(['markdown', 'pdf'])
  await expect(page.getByRole('region', { name: 'Markdown preview' })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Media preview' })).toHaveCount(0)
})

async function checkThreshold(page: Page, status: ReturnType<Page['getByRole']>, slow: boolean) {
  await page.clock.runFor(slow ? 199 : 80)
  await expect(status).toHaveCount(0)
  if (slow) {
    await page.clock.runFor(2)
    await expect(status).toBeVisible()
  }
}

async function checkMinimum(page: Page, status: ReturnType<Page['getByRole']>) {
  await page.clock.runFor(350)
  await expect(status).toBeVisible()
  await page.clock.runFor(50)
  await expect(status).toHaveCount(0)
}

test('cold open draws the workbench at once and shows one status after 1.5 s', async ({
  page,
  app,
}) => {
  const pending = await hold(page, '**/api/v1/snapshot')
  const status = page.getByRole('heading', { name: 'Loading repository…', exact: true })
  try {
    const opened = page.goto(app.url, { waitUntil: 'commit' })
    const route = await pending.request
    await opened
    const review = page.locator('[aria-label="Review"]')
    await expect(review).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'Folder path' })).toBeVisible()
    await expect(page.locator('[data-folder-loading], [data-startup-loading]')).toHaveCount(0)
    await expect(status).toHaveCount(0)
    await expect(status).toBeVisible({ timeout: 5000 })
    expect(await page.evaluate(() => performance.now())).toBeGreaterThanOrEqual(1500)
    await expect(page.locator('[data-folder-loading]')).toHaveCount(0)
    await route.continue()
    pending.release()
    await expect(status).toHaveCount(0)
  } finally {
    pending.release()
  }
})

for (const speed of ['fast', 'slow'] as const) {
  const slow = speed === 'slow'

  test(`Graph refresh uses one stable indicator (${speed})`, async ({ page, app }) => {
    await page.goto(app.url)
    const button = page.getByRole('button', { name: 'Refresh Graph' })
    await expect(button).toBeEnabled()
    const pending = await hold(page, '**/api/v1/graph?*')
    const status = page.getByText('Loading graph…', { exact: true }).locator('..')
    try {
      await pause(page)
      const box = await button.boundingBox()
      await button.click()
      const route = await pending.request
      await checkThreshold(page, status, slow)
      expect(await button.boundingBox()).toEqual(box)
      await expect(page.getByText('Loading more commits…', { exact: true })).toHaveCount(0)
      await route.continue()
      pending.release()
      await expect(button).toBeEnabled()
      if (slow) await checkMinimum(page, status)
      else await expect(status).toHaveCount(0)
    } finally {
      pending.release()
    }
  })

  test(`folder switch keeps the current view until the destination is read (${speed})`, async ({
    page,
    app,
  }) => {
    const folder = join(dirname(app.repo), 'destination')
    mkdirSync(folder)
    await page.goto(app.url)
    const input = page.getByRole('combobox', { name: 'Folder path' })
    await expect(input).toHaveValue(app.repo)
    await expect(page.getByRole('button', { name: 'Refresh Explorer' })).toBeEnabled()
    await input.fill(folder)
    const pending = await hold(page, '**/destination/api/v1/snapshot')
    const opening = page.locator('[data-folder-loading]')
    const status = page.getByRole('heading', { name: 'Loading repository…', exact: true })
    const review = page.locator('[aria-label="Review"]')
    try {
      await pause(page)
      const box = await review.boundingBox()
      await input.press('Enter')
      const route = await pending.request
      await expect(input).toHaveValue(folder)
      await page.clock.runFor(slow ? 799 : 300)
      expect(page.url()).toBe(app.url)
      await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
      await expect(opening).toHaveCount(0)
      if (slow) {
        await page.clock.runFor(2)
        await expect(opening).toBeVisible()
        await expect(opening.getByRole('heading', { name: 'Opening destination' })).toBeVisible()
      }
      await route.continue()
      pending.release()
      await expect(page).toHaveTitle('destination - Gitna')
      expect(page.url()).not.toBe(app.url)
      await expect(status).toHaveCount(0)
      await expect(page.getByText('Loading files…')).toHaveCount(0)
      expect(await review.boundingBox()).toEqual(box)
      await page.clock.runFor(400)
      await expect(opening).toHaveCount(0)
    } finally {
      pending.release()
    }
  })

  test(`first Markdown split opens with content or delayed centered feedback (${speed})`, async ({
    page,
    app,
  }) => {
    writeFileSync(join(app.repo, 'article.md'), '# Preview ready\n')
    await page.addInitScript(() => Reflect.deleteProperty(window, 'requestIdleCallback'))
    await page.goto(app.url)
    await openFile(page, 'article.md')
    const pending = await hold(page, '**/assets/markdown-preview-*.js')
    const status = page.getByText('Rendering Markdown…', { exact: true })
    const editor = page.getByRole('textbox', { name: 'article.md', exact: true })
    const button = page.getByRole('button', { name: 'Open Markdown preview to the side' })
    try {
      const box = await editor.boundingBox()
      await pause(page)
      await button.click()
      const route = await pending.request
      const split = page.locator('.markdown-split-view')
      await page.clock.runFor(slow ? 199 : 80)
      await expect(status).toHaveCount(0)
      expect(await editor.boundingBox()).toEqual(box)
      await expect(split).toHaveCount(0)
      if (slow) {
        await page.clock.runFor(2)
        await expect(split.getByRole('status', { name: '' })).toContainText('Rendering Markdown…')
        expect((await editor.boundingBox())!.width).toBeLessThan(box!.width)
      }
      await route.continue()
      pending.release()
      await expect(page.getByRole('heading', { name: 'Preview ready' })).toBeVisible()
      if (slow) await checkMinimum(page, status)
      else await expect(status).toHaveCount(0)
    } finally {
      pending.release()
    }
  })

  test(`standalone PDF covers the chunk and lease with one indicator (${speed})`, async ({
    page,
    app,
  }) => {
    writeFileSync(join(app.repo, 'pending.pdf'), pdfFixture())
    const pending = await hold(page, '**/assets/pdf-preview-*.js')
    const status = page.getByText('Loading PDF…', { exact: true })
    const pane = page.getByRole('region', { name: 'Media preview' })
    try {
      await pause(page)
      await page.goto(`${app.url}?pdf=pending.pdf`, { waitUntil: 'commit' })
      const route = await pending.request
      const box = await pane.boundingBox()
      await checkThreshold(page, status, slow)
      expect(await pane.boundingBox()).toEqual(box)
      await route.continue()
      pending.release()
      await expect(page.locator('iframe[title="PDF preview: pending.pdf"]')).toBeVisible()
      await expect(page.locator('link[rel="modulepreload"][href*="/workbench-"]')).toHaveCount(0)
      if (slow) await checkMinimum(page, status)
      else await expect(status).toHaveCount(0)
    } finally {
      pending.release()
    }
  })

  test(`command palette has in-place chunk feedback (${speed})`, async ({ page, app }) => {
    await page.goto(app.url)
    const pending = await hold(page, '**/assets/command-palette-*.js')
    const status = page.getByText('Opening command palette…', { exact: true })
    const review = page.getByRole('region', { name: 'Review', exact: true })
    try {
      await expect(review).toBeVisible()
      await pause(page)
      const box = await review.boundingBox()
      await page.getByRole('button', { name: 'Open command palette' }).click()
      const route = await pending.request
      await checkThreshold(page, status, slow)
      expect(await review.boundingBox()).toEqual(box)
      await route.continue()
      pending.release()
      await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible()
      await expect(status).toHaveCount(0)
    } finally {
      pending.release()
    }
  })

  test(`Conversations only shows empty after a successful list (${speed})`, async ({
    page,
    app,
  }) => {
    await page.goto(app.url)
    await page.getByRole('button', { name: 'Display settings' }).click()
    const pending = await hold(page, '**/api/v1/conversations?*')
    const status = page.getByText('Loading conversations…', { exact: true })
    const empty = page.getByText('No open conversations', { exact: true })
    const pane = page.locator('[data-pane=conversations]')
    try {
      await pause(page)
      await page.getByRole('switch', { name: 'Conversations' }).click()
      await page.keyboard.press('Escape')
      const header = pane.locator('[data-section=conversations]')
      if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click()
      const route = await pending.request
      const box = await pane.boundingBox()
      await checkThreshold(page, status, slow)
      expect(await pane.boundingBox()).toEqual(box)
      await expect(empty).toHaveCount(0)
      await route.continue()
      pending.release()
      await expect(empty).toBeVisible()
      if (slow) await checkMinimum(page, status)
      else await expect(status).toHaveCount(0)
    } finally {
      pending.release()
    }
  })

  test(`inline blame waits quietly without moving the editor (${speed})`, async ({ page, app }) => {
    await page.goto(app.url)
    const toggle = page.getByRole('switch', { name: 'Inline blame' })
    const settings = page.getByRole('button', { name: 'Display settings' })
    await settings.click()
    if ((await toggle.getAttribute('aria-checked')) === 'true') await toggle.click()
    await page.keyboard.press('Escape')
    await openFile(page, 'main.txt')
    await settings.click()
    const pending = await hold(page, '**/api/v1/worktree/blame?*')
    const status = page.getByText('Loading blame…', { exact: true })
    const editor = page.getByRole('textbox', { name: 'main.txt', exact: true })
    try {
      await pause(page)
      await toggle.click()
      await page.keyboard.press('Escape')
      await editor.focus()
      await page.keyboard.press('Control+Home')
      const route = await pending.request
      const box = await editor.boundingBox()
      await page.clock.runFor(slow ? 600 : 80)
      await expect(status).toHaveCount(0)
      expect(await editor.boundingBox()).toEqual(box)
      await route.continue()
      pending.release()
      await expect(page.getByRole('button', { name: /Open commit .*main change/ })).toBeVisible()
      await expect(status).toHaveCount(0)
    } finally {
      pending.release()
    }
  })
}

test('Markdown preview keeps rendered content mounted during pending revisions', async ({
  page,
  app,
}) => {
  writeFileSync(join(app.repo, 'article.md'), '# Stable preview\n\nOriginal paragraph.\n')
  await page.goto(app.url)
  await openFile(page, 'article.md')
  await page.getByRole('button', { name: 'Open Markdown preview to the side' }).click()
  const heading = page.getByRole('article', { name: 'Rendered Markdown' }).getByRole('heading')
  await expect(heading).toHaveText('Stable preview')
  const original = await heading.elementHandle()
  const editor = page.getByRole('textbox', { name: 'article.md', exact: true })
  await editor.focus()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText('Updated paragraph.')
  expect(await original!.evaluate((element) => element.isConnected)).toBe(true)
  await expect(page.getByRole('article', { name: 'Rendered Markdown' })).toContainText(
    'Updated paragraph.',
  )
  expect(await original!.evaluate((element) => element.isConnected)).toBe(true)
  await expect(page.getByText('Rendering Markdown…', { exact: true })).toHaveCount(0)
})

test('SVG preview keeps its image mounted during pending revisions', async ({ page, app }) => {
  writeFileSync(
    join(app.repo, 'picture.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="red"/></svg>',
  )
  await page.goto(app.url)
  await openFile(page, 'picture.svg')
  await page.getByRole('button', { name: 'Open SVG preview to the side' }).click()
  const image = page.getByRole('img', { name: 'SVG preview' })
  await expect(image).toHaveJSProperty('naturalWidth', 200)
  const original = await image.elementHandle()
  const editor = page.getByRole('textbox', { name: 'picture.svg', exact: true })
  await editor.focus()
  await page.keyboard.press('Control+Home')
  await page.keyboard.insertText(' ')
  expect(await original!.evaluate((element) => element.isConnected)).toBe(true)
  await expect(image).toHaveAttribute('src', /utf-8,%20/)
  expect(await original!.evaluate((element) => element.isConnected)).toBe(true)
  await expect(page.getByText('Updating SVG preview…', { exact: true })).toHaveCount(0)
})

for (const readDelay of [300, 1_000]) {
  test(`switching between two clean repositories never blinks the chrome (${readDelay} ms read)`, async ({
    page,
    app,
  }) => {
    const folders = ['clean-a', 'clean-b'].map((name) => join(dirname(app.repo), name))
    for (const folder of folders) {
      mkdirSync(folder)
      writeFileSync(join(folder, 'file.txt'), `${folder}\n`)
      for (const args of [
        ['init', '-q', '-b', 'main'],
        ['add', '.'],
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'],
      ]) {
        execFileSync('git', args, { cwd: folder })
      }
    }
    await page.goto(app.url)
    const input = page.getByRole('combobox', { name: 'Folder path' })
    const open = async (folder: string) => {
      await input.fill(folder)
      await input.press('Enter')
      await expect(page).toHaveTitle(`${basename(folder)} - Gitna`)
      await expect(page.getByRole('heading', { name: 'Working tree clean' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Refresh Graph' })).toBeEnabled()
    }
    await open(folders[0]!)
    await page.evaluate(() => {
      const frames: string[] = []
      Object.assign(window, { frames })
      const loop = () => {
        const reveal = document.querySelector<HTMLButtonElement>(
          'button[aria-label="Reveal folder in file manager"]',
        )
        const review = document.querySelector<HTMLElement>('[aria-label="Review"]')
        const fetchButton = document.querySelector<HTMLButtonElement>('button[aria-label="Fetch"]')
        if (reveal == null || reveal.disabled) frames.push('reveal unavailable')
        if (fetchButton == null || fetchButton.disabled) frames.push('fetch unavailable')
        if (review == null || !review.innerText.includes('Working tree clean')) {
          frames.push('review text missing')
        }
        if (document.querySelector('[title="1 files in Repository"]') == null) {
          frames.push('file count missing')
        }
        requestAnimationFrame(loop)
      }
      requestAnimationFrame(loop)
    })
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/snapshot'),
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, readDelay))
        await route.continue()
      },
    )
    await open(folders[1]!)
    const secondURL = page.url()
    await open(folders[0]!)
    const thirdURL = page.url()
    await page.goBack()
    await expect(page).toHaveURL(secondURL)
    await expect(page).toHaveTitle('clean-b - Gitna')
    await expect(page.getByRole('button', { name: 'Refresh Graph' })).toBeEnabled()
    await page.goForward()
    await expect(page).toHaveURL(thirdURL)
    await expect(page).toHaveTitle('clean-a - Gitna')
    await expect(page.getByRole('button', { name: 'Refresh Graph' })).toBeEnabled()
    await page.waitForTimeout(300)
    expect(await page.evaluate(() => (window as unknown as { frames: string[] }).frames)).toEqual(
      [],
    )
  })
}
