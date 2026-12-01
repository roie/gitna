import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { APIRequestContext, Locator, Page, Route } from '@playwright/test'
import { test, expect } from './fixtures.js'

interface ReviewResponse {
  generation: number
  identity: { scope: string; commit?: string; from?: string; to?: string }
  patch: string
  supplements: Array<{ path: string; kind: string; diff: { binary: boolean; tooLarge: boolean } }>
  nextCursor?: string
}

async function readReview(request: APIRequestContext, url: string): Promise<ReviewResponse> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await request.get(url)
    if (response.status() === 409 && attempt < 2) {
      await response.dispose()
      continue
    }
    if (response.status() !== 200) {
      expect(response.status(), await response.text()).toBe(200)
    }
    return (await response.json()) as ReviewResponse
  }
}

async function visibleTreeEndGap(tree: Locator): Promise<number> {
  return tree.evaluate((element) => {
    const rows = element.querySelectorAll<HTMLElement>('[role="treeitem"]')
    const last = rows.item(rows.length - 1)
    if (last == null) return Number.POSITIVE_INFINITY
    return Math.round(element.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom)
  })
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

async function switchFolderWithKeyboard(
  page: Page,
  currentPath: string,
  nextPath: string,
): Promise<void> {
  const folderPath = page.getByRole('combobox', { name: 'Folder path' })
  await expect(folderPath).toHaveValue(currentPath)
  await folderPath.fill(nextPath)
  await expect(folderPath).toHaveValue(nextPath)
  await folderPath.press('Enter')
}

test('invalid UTF-8 files show explicit errors without changing bytes', async ({ page, app }) => {
  const malformed = Buffer.from([0x61, 0xff, 0xfe, 0x62])
  const plain = join(dirname(app.repo), 'plain')
  mkdirSync(plain)
  for (const folder of [app.repo, plain]) {
    writeFileSync(join(folder, 'malformed.txt'), malformed)
  }
  await page.goto(app.url)
  for (const folder of [app.repo, plain]) {
    if (folder === plain) {
      await switchFolderWithKeyboard(page, app.repo, plain)
      await expect(page).toHaveTitle('plain - Gitna')
    }
    await page.getByRole('button', { name: 'Open command palette' }).click()
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    await palette.getByRole('combobox', { name: 'Search files and commands' }).fill('malformed.txt')
    await palette.getByRole('option', { name: /malformed\.txt/ }).click()
    await expect(page.getByRole('alert')).toContainText('This file contains invalid UTF-8 text.')
    await expect(page.getByRole('textbox', { name: 'malformed.txt', exact: true })).toHaveCount(0)
    expect(readFileSync(join(folder, 'malformed.txt'))).toEqual(malformed)
  }
})

test('clean repository supports a message-only amend', async ({ page, app }) => {
  runGit(app.repo, 'reset', '--hard', 'HEAD')
  runGit(app.repo, 'clean', '-fd')
  const beforeCount = runGit(app.repo, 'rev-list', '--count', 'HEAD')

  await page.goto(app.url)
  const amend = page.getByRole('switch', { name: 'Amend' })
  await expect(amend).toBeEnabled()
  await amend.click()
  await page.getByPlaceholder('Commit message').fill('amended message only')
  const commit = page.getByRole('button', { name: 'Commit', exact: true })
  await expect(commit).toBeEnabled()
  await commit.click()

  await expect.poll(() => runGit(app.repo, 'log', '-1', '--format=%s')).toBe('amended message only')
  expect(runGit(app.repo, 'rev-list', '--count', 'HEAD')).toBe(beforeCount)
})

test('real binary renders repository source-control state', async ({ page, app }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: new URL(app.url).origin,
  })
  const response = await page.goto(app.url)
  expect(response?.status()).toBe(200)
  const folders = await page.evaluate(async () => {
    const response = await fetch('api/v1/folders')
    if (!response.ok) throw new Error(`folders request failed: ${response.status}`)
    return (await response.json()) as {
      current: { path: string; repository: boolean }
      recent: Array<{ path: string }>
    }
  })
  expect(folders.current).toMatchObject({ path: app.repo, repository: true })
  expect(folders.recent[0]?.path).toBe(app.repo)
  await expect(page.getByPlaceholder('Commit message')).toBeVisible()
  const repository = page.locator('[data-section="repository"]')
  const graph = page.locator('[data-section="graph"]')
  const workflow = page.locator('[data-section="workflow"]')
  const changes = page.locator('[data-section="changes"]')
  const staged = page.locator('[data-section="staged"]')
  await expect(repository).toBeVisible()
  await expect(repository).toContainText('repo')
  await expect(repository).toHaveAttribute('aria-expanded', 'false')
  await expect(graph).toHaveAttribute('aria-expanded', 'false')
  await repository.click()
  await graph.click()
  await expect(workflow).toBeVisible()
  await expect(workflow.locator('.section-title')).toHaveText('main')
  await expect(changes).toBeVisible()
  await expect(staged).toBeVisible()
  await expect(changes).toHaveAttribute('aria-expanded', 'true')
  await expect(staged).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('switch', { name: 'Amend' })).toBeEnabled()
  await expect(workflow.locator('.section-count')).toHaveAttribute('title', /changed files?/)
  const switchBranch = page.getByRole('button', { name: 'Switch branch · main' })
  await switchBranch.click()
  await expect(page.getByRole('menuitem', { name: /main.*origin\/main/ })).toBeVisible()
  await expect(page.getByText('Select a remote branch to check it out locally.')).toBeVisible()
  await expect(
    page.getByRole('menuitem', { name: 'Checkout origin/feature as feature' }),
  ).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.section-title', { hasText: /^Graph$/ })).toBeVisible()
  await expect(
    page.locator('#gitna-unstaged-tree__tree').getByRole('treeitem', {
      name: 'modified.txt',
      exact: true,
    }),
  ).toBeVisible()
  await expect(
    page
      .locator('#gitna-unstaged-tree__tree')
      .getByRole('treeitem', { name: 'untracked.txt', exact: true })
      .getByTitle('Git status: untracked'),
  ).toBeVisible()
  await expect(
    page.locator('#gitna-staged-tree__tree').getByRole('treeitem', {
      name: 'staged.txt',
      exact: true,
    }),
  ).toBeVisible()
  const repositoryTree = page.locator('#gitna-repository-tree__tree')
  const changesTree = page.locator('#gitna-unstaged-tree__tree')
  await expect(
    repositoryTree.getByRole('treeitem', { name: 'feature.txt', exact: true }),
  ).toBeVisible()
  await expect(
    repositoryTree.getByRole('treeitem', { name: 'main.txt', exact: true }),
  ).toBeVisible()
  await repositoryTree.getByRole('treeitem', { name: 'feature.txt', exact: true }).click()
  await expect(page.locator('diffs-container').filter({ hasText: 'feature.txt' })).toBeVisible()
  await expect(page.getByText('feature branch', { exact: true })).toBeVisible()
  const repositoryTabs = page.getByRole('tablist', { name: 'Open repository files' })
  const featureTab = repositoryTabs.getByRole('tab', { name: 'feature.txt' })
  await expect(featureTab).toHaveAttribute('aria-selected', 'true')
  await expect(featureTab.locator('svg use')).toHaveAttribute('href', /^#file-tree-/)
  const featureIconHref = await featureTab.locator('svg use').getAttribute('href')
  expect(featureIconHref).toBe(
    await repositoryTree
      .getByRole('treeitem', { name: 'feature.txt', exact: true })
      .locator('svg use')
      .getAttribute('href'),
  )
  await expect.poll(() => page.locator(`symbol${featureIconHref}`).count()).toBeGreaterThan(0)
  await repositoryTree.getByRole('treeitem', { name: 'main.txt', exact: true }).click()
  await expect(repositoryTabs.getByRole('tab')).toHaveCount(2)
  await expect(repositoryTabs.getByRole('tab', { name: 'main.txt' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  expect(pageErrors).not.toContainEqual(expect.stringContaining('CodeView.addItem: duplicate id'))
  await repositoryTabs.getByRole('tab', { name: 'feature.txt' }).click()
  await expect(page.getByText('feature branch', { exact: true })).toBeVisible()
  await repositoryTabs.getByRole('tab', { name: 'feature.txt' }).click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Close Others' })).toBeVisible()
  await expect(page.getByRole('menu')).toHaveCSS('box-shadow', 'none')
  await expect(page.getByRole('menuitem', { name: 'Close Left' })).toBeDisabled()
  await expect(page.getByRole('menuitem', { name: 'Close Right' })).toBeEnabled()
  await expect(page.getByRole('menuitem', { name: 'Close Clean' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Close All' })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Close', exact: true }).click()
  await expect(repositoryTabs.getByRole('tab', { name: 'feature.txt' })).toHaveCount(0)
  await expect(repositoryTabs.getByRole('tab', { name: 'main.txt' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(page.getByText('main branch', { exact: true })).toBeVisible()
  await expect(
    repositoryTree.getByRole('treeitem', { name: 'delete.txt', exact: true }),
  ).toHaveCount(0)
  const repositoryFiles = await page.evaluate(async () => {
    const response = await fetch('api/v1/files')
    if (!response.ok) throw new Error(`files request failed: ${response.status}`)
    return (await response.json()) as { paths: string[]; truncated: boolean }
  })
  expect(repositoryFiles.paths).toContain('feature.txt')
  expect(repositoryFiles.paths.some((path) => path === '.git' || path.startsWith('.git/'))).toBe(
    false,
  )
  expect(repositoryFiles.truncated).toBe(false)
  await expect.poll(() => visibleTreeEndGap(repositoryTree)).toBeLessThanOrEqual(1)
  await expect.poll(() => visibleTreeEndGap(changesTree)).toBeLessThanOrEqual(1)

  const headCommit = page.getByRole('button', { name: /^merge feature/ })
  await expect(headCommit).toContainText('main')
  await expect(headCommit).not.toContainText('Gitna E2E')
  await expect(headCommit).not.toContainText(app.headOid.slice(0, 8))
  await expect(headCommit).toHaveCSS('cursor', 'pointer')
  await expect(page.locator('[data-section="graph"]')).toHaveCSS('cursor', 'pointer')
  await headCommit.hover()
  const tooltip = page.getByRole('tooltip')
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toContainText('Gitna E2E')
  const copyCommitId = tooltip.getByTitle('Copy full commit ID')
  await expect(copyCommitId).toHaveAccessibleName(`Copy commit ID ${app.headOid.slice(0, 8)}`)
  await expect(copyCommitId).toHaveText(app.headOid.slice(0, 8))
  await copyCommitId.hover()
  await copyCommitId.click()
  await expect(copyCommitId).toHaveText('Copied!')
  await expect(copyCommitId).toHaveAccessibleName(`Copied commit ID ${app.headOid.slice(0, 8)}`)
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(app.headOid)
  if (process.env.GITNA_CAPTURE_GRAPH) {
    await page.screenshot({ path: '/tmp/gitna-graph-tooltip.png', fullPage: true })
  }
  await page.keyboard.press('Escape')
  await expect(tooltip).toBeHidden()
  await headCommit.focus()
  await expect(tooltip).toBeVisible()
  await expect(headCommit).toHaveAttribute('aria-describedby', /radix/)
  await page.keyboard.press('Escape')

  const nodeColumns = await page
    .locator('[data-graph-node]')
    .evaluateAll((nodes) => nodes.map((node) => Number(node.getAttribute('cx'))))
  expect(new Set(nodeColumns).size).toBeGreaterThan(1)
  await expect(page.getByText('base fixture', { exact: true })).toBeVisible()
  const sourcePaneBody = page.locator('[data-pane-body="source-control"]')
  const sourcePaneHeader = page.locator('[data-section="workflow"]')
  await expect(sourcePaneBody).toHaveClass(/list-scrollbar/)
  await expect(sourcePaneBody).toHaveCSS('overflow-y', 'auto')
  expect(
    await sourcePaneBody.evaluate(
      (body) => !body.contains(document.querySelector('[data-section="workflow"]')),
    ),
  ).toBe(true)
  await expect(sourcePaneHeader).toHaveCSS('font-size', '14px')
  await expect(sourcePaneHeader).toHaveCSS('text-transform', 'none')
  await expect(sourcePaneHeader.locator('svg[aria-hidden="true"]')).toBeHidden()
  await expect(sourcePaneHeader.locator('svg:visible')).toHaveCount(1)
  await expect(page.locator('[data-section="repository"] svg:visible')).toHaveCount(1)
  await expect(page.locator('[data-section="graph"] svg:visible')).toHaveCount(1)
  await expect(page.getByRole('separator', { name: 'Resize sidebar panes' })).toHaveCount(2)
  await page.getByRole('button', { name: /^base fixture/ }).click()
  const graphTree = page.locator('[id^="gitna-graph-"][id$="__tree"]')
  const graphFile = graphTree.getByRole('treeitem', {
    name: 'modified.txt',
    exact: true,
  })
  await expect(graphFile).toBeVisible()
  await graphFile.click()
  await expect(repositoryTabs.getByRole('tab', { name: 'main.txt' })).toBeVisible()
  const openWorkingFile = page.getByRole('button', {
    name: 'Open modified.txt in Repository',
  })
  await expect(openWorkingFile).toBeVisible()
  await openWorkingFile.click()
  await expect(repositoryTabs.getByRole('tab', { name: 'modified.txt' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(page.getByRole('textbox', { name: 'modified.txt' })).toContainText('unstaged change')
  await graphFile.click()
  await expect(repositoryTabs.getByRole('tab', { name: 'modified.txt' })).toBeVisible()
  const missingWorkingFile = graphTree.getByRole('treeitem', {
    name: 'delete.txt',
    exact: true,
  })
  await missingWorkingFile.click()
  await expect(page.getByRole('button', { name: 'Open delete.txt in Repository' })).toHaveCount(0)
  await graphFile.click()
  expect(
    await graphTree.evaluate((tree) => tree.scrollHeight - tree.clientHeight),
  ).toBeLessThanOrEqual(1)
  await expect.poll(() => visibleTreeEndGap(graphTree)).toBeLessThanOrEqual(1)
  const baseCommit = page.getByRole('button', { name: /^base fixture/ })
  const [nodeBox, filesBox] = await Promise.all([
    baseCommit.locator('[data-graph-node]').boundingBox(),
    page.locator('[data-graph-files]').boundingBox(),
  ])
  expect(nodeBox).not.toBeNull()
  expect(filesBox).not.toBeNull()
  expect(Math.abs(nodeBox!.x + nodeBox!.width / 2 - (filesBox!.x + 1))).toBeLessThanOrEqual(1)
  await expect(page.locator('[data-graph-segment]').first()).toHaveAttribute('stroke-width', '2')
  await expect(page.locator('[data-graph-files]')).toHaveCSS('border-left-width', '2px')

  const sourcePane = page.locator('[data-pane="source-control"]')
  const repositoryPane = page.locator('[data-pane="repository"]')
  await expect
    .poll(() =>
      sourcePaneBody.evaluate((body) => {
        const lastSection = body.lastElementChild
        if (!(lastSection instanceof HTMLElement)) return Number.POSITIVE_INFINITY
        return Math.round(
          body.getBoundingClientRect().bottom - lastSection.getBoundingClientRect().bottom,
        )
      }),
    )
    .toBeLessThanOrEqual(1)
  await graph.click()
  await expect(graph).toHaveAttribute('aria-expanded', 'false')
  const resizeHandle = page.getByRole('separator', { name: 'Resize sidebar panes' }).first()
  const [sourceBefore, repositoryBefore] = await Promise.all([
    sourcePane.boundingBox(),
    repositoryPane.boundingBox(),
  ])
  expect(sourceBefore).not.toBeNull()
  expect(repositoryBefore).not.toBeNull()
  await resizeHandle.focus()
  await page.keyboard.press('ArrowDown')
  await expect
    .poll(async () => (await sourcePane.boundingBox())?.height ?? 0)
    .toBeGreaterThan(sourceBefore!.height)
  await expect
    .poll(async () => (await repositoryPane.boundingBox())?.height ?? Number.POSITIVE_INFINITY)
    .toBeLessThan(repositoryBefore!.height)

  const repositoryResizedHeight = (await repositoryPane.boundingBox())!.height
  const sourceHeaderHeight = (await sourcePaneHeader.locator('..').boundingBox())!.height
  await sourcePaneHeader.click()
  await expect
    .poll(async () => (await sourcePane.boundingBox())?.height ?? 0)
    .toBeCloseTo(sourceHeaderHeight, 0)
  await expect(sourcePaneBody).toHaveCount(0)
  await expect
    .poll(async () => (await repositoryPane.boundingBox())?.height ?? 0)
    .toBeGreaterThan(repositoryResizedHeight)
  await sourcePaneHeader.click()
  await expect(sourcePaneBody).toHaveCount(1)

  if (process.env.GITNA_CAPTURE_GRAPH) {
    await graph.click()
    await graphTree.getByRole('treeitem').last().scrollIntoViewIfNeeded()
    await page.screenshot({ path: '/tmp/gitna-graph-refined.png', fullPage: true })
  }
})

test('Graph virtualizes loaded history while preserving expansion, focus, portals, and anchors', async ({
  page,
  app,
}) => {
  test.setTimeout(120_000)
  const oid = (index: number) => index.toString(16).padStart(40, '0')
  const commits = Array.from({ length: 600 }, (_, index) => ({
    oid: oid(index + 1),
    parents: index === 599 ? [] : [oid(index + 2)],
    subject: `virtual commit ${index.toString().padStart(3, '0')}`,
    authorName: 'Gitna benchmark',
    authorTime: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) - index * 60_000).toISOString(),
    refs: index === 0 ? [{ name: 'main', kind: 'head' }] : [],
  }))
  let refreshAddsHead = false
  let loadedCommits = 0
  await page.route('**/api/v1/graph?skip=*', async (route) => {
    const url = new URL(route.request().url())
    const skip = Number(url.searchParams.get('skip') ?? 0)
    const available =
      refreshAddsHead && skip === 0
        ? [
            {
              ...commits[0]!,
              oid: 'f'.repeat(40),
              parents: [commits[0]!.oid],
              subject: 'new virtual head',
              refs: [{ name: 'main', kind: 'head' }],
            },
            ...commits,
          ]
        : commits
    const pageCommits = available.slice(skip, skip + 100)
    loadedCommits =
      skip === 0 ? pageCommits.length : Math.max(loadedCommits, skip + pageCommits.length)
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        commits: pageCommits,
        generation: refreshAddsHead ? 2 : 1,
        hasMore: skip + pageCommits.length < available.length,
        tip: refreshAddsHead ? 'f'.repeat(40) : commits[0]!.oid,
      }),
    })
  })
  await page.route('**/api/v1/graph/count?*', async (route) => {
    const url = new URL(route.request().url())
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        generation: Number(url.searchParams.get('generation')),
        tip: url.searchParams.get('tip'),
        total: refreshAddsHead ? 601 : 600,
      }),
    })
  })
  await page.route('**/api/v1/commit/*/files', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        files: Array.from({ length: 40 }, (_, index) => ({
          path: `src/virtual-${index.toString().padStart(2, '0')}.ts`,
          kind: 'modified',
        })),
        stats: { files: 40, additions: 40, deletions: 0, binaryFiles: 0 },
      }),
    })
  })

  await page.goto(app.url)
  await page.locator('[data-section="graph"]').click()
  const graph = page.locator('[data-pane="graph"]')
  const graphBody = graph.locator('[data-pane-body="graph"]')
  const virtualList = graph.getByRole('list', { name: 'Commits' })
  await expect(virtualList).toBeVisible()
  await expect.poll(() => graph.locator('.graph-row').count()).toBeGreaterThan(0)
  expect(await graph.locator('.graph-row').count()).toBeLessThanOrEqual(30)
  const loadedCount = async () => loadedCommits
  await expect(graph.locator('[data-section="graph"] .section-count')).toHaveText('600')
  await expect(graph.locator('.graph-row').first()).toHaveAttribute('aria-setsize', '600')
  const loadPage = async () => {
    const previous = await loadedCount()
    await page.getByRole('button', { name: 'Graph actions' }).click()
    const loadMore = page.getByRole('menuitem', { name: 'Load more commits' })
    await expect(loadMore).toBeEnabled()
    await loadMore.click()
    await expect(page.getByRole('menu', { name: 'Graph actions' })).toHaveCount(0)
    await expect.poll(loadedCount).toBeGreaterThan(previous)
  }
  for (let pageIndex = 1; pageIndex < 5; pageIndex += 1) await loadPage()
  await expect.poll(loadedCount).toBe(500)
  await expect(page.getByRole('button', { name: 'Graph actions' })).toBeFocused()

  const topVisibleOid = async () =>
    graphBody.evaluate((body) => {
      const bodyTop = body.getBoundingClientRect().top
      const rows = [...body.querySelectorAll<HTMLElement>('.graph-row')].sort(
        (left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top,
      )
      return (
        rows.find((row) => row.getBoundingClientRect().bottom > bodyTop)?.dataset.graphOid ?? null
      )
    })
  const topBeforeAppend = await topVisibleOid()
  await loadPage()
  await expect.poll(loadedCount).toBe(600)
  await expect.poll(topVisibleOid).toBe(topBeforeAppend)
  expect(await graph.locator('.graph-row').count()).toBeLessThanOrEqual(30)
  await expect(graph.locator('.graph-row').last()).toHaveAttribute('aria-setsize', '600')

  await expect(page.getByRole('button', { name: 'Graph actions' })).toBeFocused()
  const firstDisclosure = graph.locator('[data-graph-disclosure]').first()
  await firstDisclosure.focus()
  await expect(firstDisclosure).toBeFocused()
  await page.keyboard.press('End')
  const focusedAtEnd = graph.locator('[data-graph-index="599"] [data-graph-disclosure]')
  await focusedAtEnd.focus()
  await expect(focusedAtEnd).toBeFocused()
  await page.keyboard.press('Home')
  const headDisclosure = graph.locator('[data-graph-index="0"] [data-graph-disclosure]')
  await expect(headDisclosure).toBeFocused()
  await headDisclosure.click()
  const expandedRow = graph.locator('[data-graph-index="0"]')
  await expect(expandedRow.getByRole('tree')).toBeVisible()
  await expect.poll(async () => (await expandedRow.boundingBox())?.height ?? 0).toBeGreaterThan(28)
  const expandedHeight = (await expandedRow.boundingBox())!.height
  expect(await graph.locator('.graph-row').count()).toBeLessThanOrEqual(30)

  const secondActions = graph.locator('[data-graph-index="1"]').getByRole('button', {
    name: 'Actions for virtual commit 001',
  })
  await secondActions.click()
  await expect(page.getByRole('menuitem', { name: 'Cherry-pick' })).toBeVisible()
  await graphBody.evaluate((body) => {
    body.scrollTop = body.scrollHeight
  })
  await expect(graph.locator('[data-graph-index="1"]')).toHaveCount(1)
  await expect(page.getByRole('menuitem', { name: 'Cherry-pick' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(secondActions).toBeFocused()

  await page.setViewportSize({ width: 390, height: 844 })
  const openSourceControl = page.getByRole('button', { name: 'Open Source Control' })
  if (await openSourceControl.isVisible()) await openSourceControl.click()
  const paneStack = page.locator('.pane-stack')
  await paneStack.evaluate((pane) => {
    pane.scrollTop = pane.scrollHeight
  })
  await expect.poll(() => graph.locator('.graph-row').count()).toBeLessThanOrEqual(35)
  await expect(graph.locator('[data-graph-index="599"]')).toBeVisible()

  await page.setViewportSize({ width: 1280, height: 720 })
  await graphBody.evaluate(
    (body, offset) => {
      body.scrollTop = offset
    },
    expandedHeight + 50 * 28,
  )
  const anchorRow = graph.locator('[data-graph-index="50"]')
  await expect(anchorRow).toBeVisible()
  await anchorRow.locator('[data-graph-disclosure]').focus()
  const topBeforeRefresh = await topVisibleOid()
  refreshAddsHead = true
  await page.getByRole('button', { name: 'Refresh Graph' }).click()
  await expect.poll(loadedCount).toBe(100)
  await expect.poll(topVisibleOid).toBe(topBeforeRefresh)
  const anchoredDisclosure = graph
    .locator(`[data-graph-oid="${topBeforeRefresh}"]`)
    .locator('[data-graph-disclosure]')
  await anchoredDisclosure.focus()
  await page.keyboard.press('Home')
  await expect(graph.locator('[data-graph-index="0"]')).toHaveAttribute(
    'data-graph-oid',
    'f'.repeat(40),
  )

  const adjacentGutters = graph.locator(
    '[data-graph-index="2"] [data-graph-gutter], [data-graph-index="3"] [data-graph-gutter]',
  )
  await expect(adjacentGutters).toHaveCount(2)
  const laneGap = await adjacentGutters.evaluateAll((gutters) => {
    const boxes = gutters
      .map((gutter) => gutter.getBoundingClientRect())
      .sort((left, right) => left.top - right.top)
    return Math.abs(boxes[0]!.bottom - boxes[1]!.top)
  })
  expect(laneGap).toBeLessThanOrEqual(1)
})

test('every current file in a Graph commit review can be opened', async ({ page, app }) => {
  mkdirSync(join(app.repo, 'nested'))
  writeFileSync(join(app.repo, 'nested', 'first.txt'), 'first\n')
  writeFileSync(join(app.repo, 'nested', 'second.txt'), 'second\n')
  runGit(app.repo, 'add', '--', 'nested')
  runGit(app.repo, 'commit', '-m', 'two file fixture')

  await page.goto(app.url)
  await page.locator('[data-section="graph"]').click()
  const commit = page.getByRole('button', { name: /^two file fixture/ })
  await expect(commit).toBeVisible({ timeout: 30_000 })
  await commit.click()
  await page
    .locator('.graph-row')
    .filter({ has: commit })
    .getByRole('treeitem', { name: 'first.txt', exact: true })
    .click()
  await expect(
    page.getByRole('button', { name: 'Open nested/first.txt in Repository' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Open nested/second.txt in Repository' }).click()
  await expect(page.getByRole('textbox', { name: 'nested/second.txt' })).toContainText('second')
})

test('Graph deletion does not open a re-added current file', async ({ page, app }) => {
  runGit(app.repo, 'reset', '--hard', 'HEAD')
  runGit(app.repo, 'clean', '-fd')
  writeFileSync(join(app.repo, 'readded.txt'), 'committed content\n')
  runGit(app.repo, 'add', '--', 'readded.txt')
  runGit(app.repo, 'commit', '-m', 'add readded fixture')
  runGit(app.repo, 'rm', '--', 'readded.txt')
  runGit(app.repo, 'commit', '-m', 'historical deletion fixture')
  writeFileSync(join(app.repo, 'readded.txt'), 'current replacement\n')
  runGit(app.repo, 'add', '--', 'readded.txt')
  runGit(app.repo, 'commit', '-m', 're-add current fixture')
  expect(readFileSync(join(app.repo, 'readded.txt'), 'utf8')).toBe('current replacement\n')

  await page.goto(app.url)
  await page.locator('[data-section="graph"]').click()
  await expect(page.getByRole('button', { name: /^re-add current fixture/ })).toBeVisible({
    timeout: 30_000,
  })
  const deletedRow = page.locator('.graph-row').filter({
    has: page.getByRole('button', { name: /^historical deletion fixture/ }),
  })
  await deletedRow.getByRole('button', { name: /^historical deletion fixture/ }).click()
  await deletedRow.getByRole('treeitem', { name: 'readded.txt', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Open readded.txt in Repository' })).toHaveCount(0)
  if (process.env.GITNA_CAPTURE_REVIEW_FIXES) {
    await page.screenshot({ path: '/tmp/gitna-graph-deleted-current.png', fullPage: true })
  }
})

test('repository invalidations refresh the review without remounting it', async ({ page, app }) => {
  await page.goto(app.url)
  const viewer = page.locator('.code-view')
  await expect(viewer).toBeVisible()
  const mountedViewer = await viewer.elementHandle()
  expect(mountedViewer).not.toBeNull()

  writeFileSync(join(app.repo, 'modified.txt'), 'viewer refresh marker\n')

  await expect(
    page.locator('diffs-container').filter({ hasText: 'viewer refresh marker' }),
  ).toBeVisible()
  expect(await mountedViewer!.evaluate((element) => element.isConnected)).toBe(true)
})

test('review loads the next file in the background without remounting CodeView', async ({
  page,
  app,
}) => {
  let releaseSecondPage!: () => void
  let markSecondPageRequested!: () => void
  const secondPageReady = new Promise<void>((resolve) => {
    releaseSecondPage = resolve
  })
  const secondPageRequested = new Promise<void>((resolve) => {
    markSecondPageRequested = resolve
  })
  const patch = (path: string, lines: readonly string[]) => `diff --git a/${path} b/${path}
new file mode 100644
--- /dev/null
+++ b/${path}
@@ -0,0 +1,${lines.length} @@
${lines.map((line) => `+${line}`).join('\n')}
`
  await page.route('**/api/v1/review?*', async (route) => {
    const params = new URL(route.request().url()).searchParams
    const cursor = params.get('cursor')
    const second = cursor != null || params.get('selected') === 'untracked.txt'
    if (cursor != null) {
      markSecondPageRequested()
      await secondPageReady
    }
    await route.fulfill({
      json: {
        generation: 7,
        identity: { scope: 'unstaged' },
        patch: second
          ? patch('untracked.txt', ['second review page'])
          : patch('page-one.txt', [
              'first review page',
              ...Array.from({ length: 200 }, (_, index) => `review line ${index + 1}`),
            ]),
        supplements: [],
        nextCursor: second ? undefined : 'next-page',
      } satisfies ReviewResponse,
    })
  })

  await page.goto(app.url)
  const viewer = page.locator('.code-view')
  await expect(page.getByText('first review page', { exact: true })).toBeVisible()
  const mountedViewer = await viewer.elementHandle()
  expect(mountedViewer).not.toBeNull()
  await secondPageRequested
  releaseSecondPage()
  await page
    .locator('#gitna-unstaged-tree__tree')
    .getByRole('treeitem', { name: 'untracked.txt', exact: true })
    .click()
  await expect(page.getByText('second review page', { exact: true })).toBeVisible()
  expect(await mountedViewer!.evaluate((element) => element.isConnected)).toBe(true)
})

test('selecting a change beyond the first review page loads it immediately', async ({
  page,
  app,
}) => {
  for (let index = 0; index < 30; index += 1) {
    writeFileSync(
      join(app.repo, `zz-page-${index.toString().padStart(2, '0')}.txt`),
      `page ${index}\n`,
    )
  }

  await page.goto(app.url)
  const viewer = page.locator('.code-view')
  await expect(viewer).toBeVisible()
  const mountedViewer = await viewer.elementHandle()
  expect(mountedViewer).not.toBeNull()

  const changesTree = page.locator('#gitna-unstaged-tree__tree')
  await changesTree.locator('[data-file-tree-virtualized-scroll="true"]').evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight
    scroller.dispatchEvent(new Event('scroll'))
  })
  await changesTree.getByRole('treeitem', { name: 'zz-page-29.txt', exact: true }).click()

  await expect(page.getByText('page 29', { exact: true })).toBeVisible()
  expect(await mountedViewer!.evaluate((element) => element.isConnected)).toBe(true)
})

test('the first review request carries a few files and the rest load in the background', async ({
  page,
  app,
}) => {
  for (let index = 0; index < 30; index += 1) {
    writeFileSync(
      join(app.repo, `zz-page-${index.toString().padStart(2, '0')}.txt`),
      `page ${index}\n`,
    )
  }
  const requests: { lead: string | null; cursor: string | null; files: number }[] = []
  page.on('response', async (response) => {
    const url = new URL(response.url())
    if (!url.pathname.endsWith('/api/v1/review') || response.status() !== 200) return
    const body = (await response.json()) as ReviewResponse
    requests.push({
      lead: url.searchParams.get('lead'),
      cursor: url.searchParams.get('cursor'),
      files: body.supplements.length + (body.patch.match(/^diff --git /gm)?.length ?? 0),
    })
  })

  await page.goto(app.url)
  await expect(page.locator('.code-view')).toBeVisible()
  await expect.poll(() => requests.some((request) => request.cursor != null)).toBe(true)
  expect(requests[0]).toEqual({ lead: '1', cursor: null, files: 5 })

  const changesTree = page.locator('#gitna-unstaged-tree__tree')
  await changesTree.locator('[data-file-tree-virtualized-scroll="true"]').evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight
    scroller.dispatchEvent(new Event('scroll'))
  })
  await changesTree.getByRole('treeitem', { name: 'zz-page-29.txt', exact: true }).click()
  await expect(page.getByText('page 29', { exact: true })).toBeVisible()
  await changesTree.getByRole('treeitem', { name: 'zz-page-28.txt', exact: true }).click()
  await expect(page.getByText('page 28', { exact: true })).toBeVisible()
})

test('working files and staged or unstaged diffs navigate as one file', async ({ page, app }) => {
  writeFileSync(join(app.repo, 'staged.txt'), 'unstaged change after staging\n')
  mkdirSync(join(app.repo, 'nested'))
  writeFileSync(join(app.repo, 'nested/navigation.txt'), 'navigate from list view\n')

  await page.goto(app.url)
  const repositoryHeader = page.locator('[data-section="repository"]')
  const repositoryTree = page.locator('#gitna-repository-tree__tree')
  const changesTree = page.locator('#gitna-unstaged-tree__tree')
  const stagedTree = page.locator('#gitna-staged-tree__tree')

  await changesTree
    .getByRole('treeitem', { name: 'navigation.txt', exact: true })
    .click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Open in Explorer' }).click()
  await expect(page.getByRole('textbox', { name: 'nested/navigation.txt' })).toBeVisible()
  await expect(
    repositoryTree.getByRole('treeitem', { name: 'navigation.txt', exact: true }),
  ).toHaveAttribute('aria-selected', 'true')

  await changesTree.getByRole('treeitem', { name: 'modified.txt', exact: true }).click()
  await page.getByRole('button', { name: 'More actions for modified.txt', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Open modified.txt in Repository' }).click()
  await expect(repositoryHeader).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('textbox', { name: 'modified.txt' })).toBeVisible()
  await expect(
    repositoryTree.getByRole('treeitem', { name: 'modified.txt', exact: true }),
  ).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Alt+ArrowDown')
  await expect(page.getByRole('textbox', { name: 'modified.txt' })).toBeVisible()

  await page.getByRole('button', { name: 'View changes for modified.txt' }).click()
  await expect(
    changesTree.getByRole('treeitem', { name: 'modified.txt', exact: true }),
  ).toHaveAttribute('aria-selected', 'true')
  await expect(
    page.getByRole('button', { name: 'More actions for modified.txt', exact: true }),
  ).toBeVisible()

  await repositoryTree.getByRole('treeitem', { name: 'staged.txt', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'staged.txt' })).toBeVisible()
  await page.getByRole('button', { name: 'Choose changes to view for staged.txt' }).click()
  await expect(page.getByRole('menuitem', { name: 'View Unstaged Changes' })).toBeVisible()
  await page.getByRole('menuitem', { name: 'View Staged Changes' }).click()
  await expect(
    stagedTree.getByRole('treeitem', { name: 'staged.txt', exact: true }),
  ).toHaveAttribute('aria-selected', 'true')

  const stagedChange = stagedTree.getByRole('treeitem', { name: 'staged.txt', exact: true })
  const stagedChangeBox = await stagedChange.boundingBox()
  expect(stagedChangeBox).not.toBeNull()
  await stagedChange.click({ button: 'right' })
  const stagedMenuBox = await page.getByRole('menu').boundingBox()
  expect(stagedMenuBox).not.toBeNull()
  expect(
    Math.abs(stagedMenuBox!.x - (stagedChangeBox!.x + stagedChangeBox!.width / 2)),
  ).toBeLessThan(8)
  expect(
    Math.abs(stagedMenuBox!.y - (stagedChangeBox!.y + stagedChangeBox!.height / 2)),
  ).toBeLessThan(8)
  await page.getByRole('menuitem', { name: 'Open in Explorer' }).click()
  await expect(page.getByRole('textbox', { name: 'staged.txt' })).toBeVisible()

  await repositoryTree
    .getByRole('treeitem', { name: 'staged.txt', exact: true })
    .click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'View Unstaged Changes' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'View Staged Changes' })).toBeVisible()
  await page.keyboard.press('Escape')

  await expect(
    repositoryTree.getByRole('treeitem', { name: 'navigation.txt', exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Explorer actions' }).click()
  await page.getByRole('menuitem', { name: /Show as List/ }).click()
  await repositoryTree
    .getByRole('treeitem', { name: 'nested › navigation.txt', exact: true })
    .click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'View Unstaged Changes' }).click()
  await expect(
    page.getByRole('button', { name: 'More actions for nested/navigation.txt', exact: true }),
  ).toBeVisible()
})

test('many repository tabs follow Zed-style horizontal scrolling', async ({ page, app }) => {
  await page.setViewportSize({ width: 900, height: 720 })
  await page.goto(app.url)
  await page.locator('[data-section="repository"]').click()

  const repositoryTree = page.locator('#gitna-repository-tree__tree')
  const paths = [
    'feature.txt',
    'main.txt',
    'modified.txt',
    'rename-new.txt',
    'staged.txt',
    'two-hunk.txt',
    'untracked.txt',
    'large-untracked.txt',
  ]
  for (const path of paths) {
    await repositoryTree.getByRole('treeitem', { name: path, exact: true }).click()
  }

  const repositoryTabs = page.getByRole('tablist', { name: 'Open repository files' })
  await expect(repositoryTabs).toHaveClass(/no-scrollbar/)
  await expect(repositoryTabs).toHaveCSS('scrollbar-width', 'none')
  await expect(repositoryTabs.getByRole('tab')).toHaveCount(paths.length)
  await expect
    .poll(() => repositoryTabs.evaluate((tabs) => tabs.scrollWidth > tabs.clientWidth))
    .toBe(true)
  const activeTab = repositoryTabs.getByRole('tab', { name: 'large-untracked.txt', exact: true })
  await expect(activeTab).toHaveAttribute('aria-selected', 'true')
  await expect
    .poll(async () => {
      const [tabs, active] = await Promise.all([
        repositoryTabs.boundingBox(),
        activeTab.boundingBox(),
      ])
      return (
        tabs != null &&
        active != null &&
        active.x >= tabs.x &&
        active.x + active.width <= tabs.x + tabs.width
      )
    })
    .toBe(true)

  const initialScrollLeft = await repositoryTabs.evaluate((tabs) => tabs.scrollLeft)
  expect(initialScrollLeft).toBeGreaterThan(0)
  await repositoryTabs.hover()
  await page.mouse.wheel(0, -300)
  await expect
    .poll(() => repositoryTabs.evaluate((tabs) => tabs.scrollLeft))
    .toBeLessThan(initialScrollLeft)

  const middleClickTab = repositoryTabs.getByRole('tab', { name: 'feature.txt', exact: true })
  await middleClickTab.click({ button: 'middle' })
  await expect(middleClickTab).toHaveCount(0)

  let dirtyTab = repositoryTabs.getByRole('tab', { name: /^main\.txt/ })
  await dirtyTab.click()
  const dirtyEditor = page.getByRole('textbox', { name: 'main.txt' })
  await dirtyEditor.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('unsaved tab draft')
  dirtyTab = repositoryTabs.getByRole('tab', { name: /main\.txt Unsaved changes/ })
  await expect(dirtyTab).toBeVisible()
  const survivingTab = repositoryTabs.getByRole('tab', { name: 'staged.txt', exact: true })
  await survivingTab.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Close Others' }).click()
  const bulkCloseConfirmation = page.getByRole('alertdialog', {
    name: 'Discard unsaved changes to main.txt?',
  })
  await expect(bulkCloseConfirmation).toBeVisible()
  await bulkCloseConfirmation.getByRole('button', { name: 'Cancel' }).click()
  await expect(repositoryTabs.getByRole('tab')).toHaveCount(paths.length - 1)
  await expect(dirtyTab).toBeVisible()

  await survivingTab.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Close Others' }).click()
  await bulkCloseConfirmation.getByRole('button', { name: 'Discard changes' }).click()
  await expect(repositoryTabs.getByRole('tab')).toHaveCount(1)
  await expect(survivingTab).toBeVisible()
})

test('sync status exposes outgoing review', async ({ page, app }) => {
  runGit(app.repo, 'commit', '-qm', 'outgoing fixture')

  await page.goto(app.url)
  await expect(page.locator('[data-section="workflow"] .section-title')).toHaveText('main')
  const syncStatus = page.getByRole('button', { name: '1 outgoing commit · origin/main' })
  await expect(syncStatus).toHaveText('↑1')
  await syncStatus.hover()
  await expect(page.getByRole('tooltip')).toHaveText('1 outgoing commit · origin/main')

  await page.getByRole('button', { name: 'More actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Review outgoing (1)' }).click()
  await expect(page.getByText('staged change', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Stage file staged.txt' })).toHaveCount(0)
})

test('raster images replace the code body', async ({ page, app }) => {
  const imagePath = join(app.repo, 'preview.png')
  const before = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  writeFileSync(imagePath, before)
  runGit(app.repo, 'add', 'preview.png')
  runGit(app.repo, 'commit', '-qm', 'add preview image')
  writeFileSync(imagePath, Buffer.concat([before, Buffer.from('changed')]))
  writeFileSync(join(app.repo, 'untracked-preview.png'), before)

  await page.goto(app.url)
  await expect(page.getByRole('region', { name: 'Review' })).toBeVisible({
    timeout: 20_000,
  })
  await page
    .locator('#gitna-unstaged-tree__tree')
    .getByRole('treeitem', { name: 'untracked-preview.png', exact: true })
    .click()
  await expect(
    page.getByRole('img', { name: 'Image preview for untracked-preview.png' }),
  ).toBeVisible()
  await expect
    .poll(() =>
      page.locator('.cv-scrollbar').evaluate((viewer) => viewer.scrollHeight - viewer.clientHeight),
    )
    .toBeGreaterThan(0)
  await page
    .locator('#gitna-unstaged-tree__tree')
    .getByRole('treeitem', { name: 'preview.png', exact: true })
    .click()

  const previous = page.getByRole('img', { name: 'Previous image for preview.png' })
  const current = page.getByRole('img', { name: 'Image preview for preview.png' })
  await expect(previous).toBeVisible()
  await expect(current).toBeVisible()
  await expect(previous).toHaveCSS('object-fit', 'contain')
  await expect(current).toHaveCSS('object-fit', 'contain')
  const previousFrameLocator = previous.locator('../..')
  const currentFrameLocator = current.locator('../..')
  const previousPane = previous.locator('../../..')
  const currentPane = current.locator('../../..')
  await expect(previousPane).toHaveCSS('border-right-width', '1px')
  await expect(currentPane).toHaveCSS('border-left-width', '1px')
  await expect(previousFrameLocator).toHaveCSS('padding', '24px')
  await expect(currentFrameLocator).toHaveCSS('padding', '24px')
  const [previousBox, currentBox, previousFrame, currentFrame] = await Promise.all([
    previous.boundingBox(),
    current.boundingBox(),
    previousFrameLocator.boundingBox(),
    currentFrameLocator.boundingBox(),
  ])
  expect(previousBox).not.toBeNull()
  expect(currentBox).not.toBeNull()
  expect(previousFrame).not.toBeNull()
  expect(currentFrame).not.toBeNull()
  expect(previousBox!.width).toBeCloseTo(currentBox!.width, 0)
  expect(previousBox!.height).toBeCloseTo(currentBox!.height, 0)
  expect(previousFrame!.width).toBeCloseTo(currentFrame!.width, 0)
  expect(previousFrame!.height).toBeCloseTo(currentFrame!.height, 0)
  expect(previousBox!.x - previousFrame!.x).toBeGreaterThanOrEqual(23)
  expect(previousBox!.y - previousFrame!.y).toBeGreaterThanOrEqual(23)
  expect(
    previousFrame!.x + previousFrame!.width - previousBox!.x - previousBox!.width,
  ).toBeGreaterThanOrEqual(23)
  expect(
    previousFrame!.y + previousFrame!.height - previousBox!.y - previousBox!.height,
  ).toBeGreaterThanOrEqual(23)
  expect(previousFrame!.height).toBeGreaterThan((page.viewportSize()?.height ?? 0) * 0.8)
  await expect(page.getByText(/^(Before|After)$/)).toHaveCount(0)

  const openCurrentImage = page.getByRole('button', {
    name: 'Open Image preview for preview.png in image viewer',
  })
  await openCurrentImage.focus()
  await page.keyboard.press('Enter')
  const imageViewer = page.getByRole('dialog', {
    name: 'Image viewer: Image preview for preview.png',
  })
  await expect(imageViewer).toBeVisible()
  const lightboxImage = imageViewer.getByRole('img', {
    name: 'Image preview for preview.png',
  })
  await expect(lightboxImage).toBeVisible()
  await expect(lightboxImage).not.toHaveClass(/shadow/)
  await expect(imageViewer).toHaveClass(/bg-black\/70/)
  await page.keyboard.press('Escape')
  await expect(imageViewer).not.toBeVisible()

  const imageHeader = page
    .getByRole('button', { name: 'Stage file preview.png' })
    .locator('xpath=ancestor::diffs-container')
  await imageHeader.getByRole('button', { name: 'Collapse diff' }).click()
  await expect(previous).not.toBeVisible()
  await expect(current).not.toBeVisible()
  await imageHeader.getByRole('button', { name: 'Expand diff' }).click()
  await expect(current).toBeVisible()
  const textBackground = await page
    .getByRole('button', { name: 'Stage file modified.txt' })
    .locator('xpath=ancestor::diffs-container')
    .evaluate(
      (host) =>
        getComputedStyle(host.shadowRoot!.querySelector<HTMLElement>('pre')!).backgroundColor,
    )

  await page.locator('[data-section="repository"]').click()
  await page
    .locator('#gitna-repository-tree__tree')
    .getByRole('treeitem', { name: 'preview.png', exact: true })
    .click()
  const repositoryImage = page.getByRole('img', { name: 'preview.png', exact: true })
  await expect(repositoryImage).toBeVisible()
  const imageContainer = repositoryImage.locator('xpath=ancestor::diffs-container')
  await expect(imageContainer.locator('[data-line-number-content]:visible')).toHaveCount(0)
  await expect(imageContainer.locator('pre:visible')).toHaveCount(0)
  const imageBackground = await imageContainer.evaluate(
    (host) =>
      getComputedStyle(host.shadowRoot!.querySelector<HTMLElement>('[data-custom-body]')!)
        .backgroundColor,
  )
  expect(imageBackground).toBe(textBackground)

  await page.locator('[data-section="graph"]').click()
  await page.getByRole('button', { name: 'Refresh Graph' }).click()
  const imageCommit = page.getByRole('button', { name: /^add preview image/ })
  await expect(imageCommit).toBeVisible()
  await imageCommit.click()
  await page
    .locator('[id^="gitna-graph-"][id$="__tree"]')
    .getByRole('treeitem', { name: 'preview.png', exact: true })
    .click()
  await expect(current).toBeVisible()

  await page.reload()
  await page.locator('[data-section="repository"]').click()
  await page
    .locator('#gitna-repository-tree__tree')
    .getByRole('treeitem', { name: 'preview.png', exact: true })
    .click()
  await expect(repositoryImage).toBeVisible()
  await expect(
    repositoryImage.locator('xpath=ancestor::diffs-container').locator('pre:visible'),
  ).toHaveCount(0)
})

test('folder path switches the live session and remains fully editable', async ({ page, app }) => {
  const nextRepo = join(dirname(app.repo), 'next-repository-with-a-long-location-name')
  mkdirSync(nextRepo)
  runGit(nextRepo, 'init', '-q', '-b', 'trunk')
  runGit(nextRepo, 'config', 'user.email', 'e2e@example.com')
  runGit(nextRepo, 'config', 'user.name', 'Gitna E2E')
  writeFileSync(join(nextRepo, 'next.txt'), 'next repository\n')
  runGit(nextRepo, 'add', '--', 'next.txt')
  runGit(nextRepo, 'commit', '-qm', 'next repository')

  await page.goto(app.url)
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
  const pathInput = page.getByRole('combobox', { name: 'Folder path' })
  await expect(pathInput).toHaveValue(app.repo)
  await pathInput.fill(nextRepo)
  const openFolder = page.getByRole('button', { name: 'Switch folder' })
  await expect(openFolder).toBeVisible()
  await openFolder.click()

  await expect(pathInput).toHaveValue(nextRepo)
  await expect(page).toHaveTitle(`${basename(nextRepo)} - Gitna`)
  await expect(openFolder).not.toBeVisible()
  await expect(page.locator('[data-section="workflow"]')).toContainText('trunk')
  await expect(page.locator('[data-section="workflow"] .section-count')).toHaveCount(0)
  await expect(page.getByRole('switch', { name: 'Amend' })).toBeEnabled()
  await expect(
    page.getByRole('region', { name: 'Source Control workflow' }).getByText('Working tree clean'),
  ).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Review' }).getByRole('status')).toContainText(
    'Working tree clean',
  )
  await expect(page.locator('[data-section="repository"]')).toContainText(
    'next-repository-with-a-long-location-name',
  )
  const clearPath = page.getByRole('button', { name: 'Clear folder path' })
  await page.mouse.move(0, 0)
  await expect(clearPath).toHaveCSS('opacity', '0')
  await pathInput.hover()
  await expect(clearPath).toHaveCSS('opacity', '0.5')
  const inputBox = await pathInput.boundingBox()
  const clearBox = await clearPath.boundingBox()
  expect(inputBox).not.toBeNull()
  expect(clearBox).not.toBeNull()
  expect(clearBox!.x - (inputBox!.x + inputBox!.width)).toBe(4)
  await expect(page.getByRole('button', { name: 'Reveal folder in file manager' })).toBeVisible()

  await pathInput.focus()
  const recentFolders = page.getByRole('listbox', { name: 'Recent folders' })
  const previousFolder = recentFolders.getByRole('option', {
    name: new RegExp(basename(app.repo)),
  })
  await expect(recentFolders).toBeVisible()
  await expect(recentFolders).toHaveCSS('box-shadow', 'none')
  await previousFolder.hover()
  const openPreviousInNewTab = recentFolders.getByRole('button', {
    name: `Open ${basename(app.repo)} in new tab`,
  })
  const removePreviousFromRecent = recentFolders.getByRole('button', {
    name: `Remove ${basename(app.repo)} from recent folders`,
  })
  await expect(openPreviousInNewTab).toBeVisible()
  await expect(removePreviousFromRecent).toBeVisible()
  const popupPromise = page.waitForEvent('popup')
  await openPreviousInNewTab.click()
  const previousPage = await popupPromise
  await expect(previousPage).toHaveTitle(`${basename(app.repo)} - Gitna`)
  await previousPage.close()
  await expect(page).toHaveTitle(`${basename(nextRepo)} - Gitna`)
  await page.keyboard.press('ArrowDown')
  await expect(previousFolder).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(pathInput).toHaveValue(app.repo)
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)

  await pathInput.focus()
  const nextFolderOption = recentFolders.getByRole('option', {
    name: new RegExp(basename(nextRepo)),
  })
  await nextFolderOption.hover()
  await recentFolders
    .getByRole('button', {
      name: `Remove ${basename(nextRepo)} from recent folders`,
    })
    .click()
  await expect(nextFolderOption).toHaveCount(0)
})

test('folder switches and browser history reuse the document and workers without losing dirty-file protection', async ({
  page,
  app,
}) => {
  const nextRepo = join(dirname(app.repo), 'persistent-folder')
  mkdirSync(nextRepo)
  runGit(nextRepo, 'init', '-q', '-b', 'persistent')
  runGit(nextRepo, 'config', 'user.email', 'e2e@example.com')
  runGit(nextRepo, 'config', 'user.name', 'Gitna E2E')
  writeFileSync(join(nextRepo, 'next.txt'), 'original destination\n')
  runGit(nextRepo, 'add', '--', 'next.txt')
  runGit(nextRepo, 'commit', '-qm', 'destination')
  writeFileSync(join(nextRepo, 'next.txt'), 'PERSISTENT_DESTINATION_DIFF\n')
  await page.addInitScript(() => {
    const OriginalWorker = window.Worker
    const state = window as unknown as Window & {
      gitnaWorkerStarts: number
      gitnaGutterWorkerStarts: number
    }
    state.gitnaWorkerStarts = 0
    state.gitnaGutterWorkerStarts = 0
    window.Worker = class extends OriginalWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        state.gitnaWorkerStarts += 1
        if (String(url).includes('gutter-changes-worker')) state.gitnaGutterWorkerStarts += 1
      }
    }
  })
  await page.goto(app.url)
  await expect(page.getByRole('switch', { name: 'Amend' })).toBeEnabled()
  await expect(page.locator('diffs-container').first()).toBeVisible()
  const lifetime = () =>
    page.evaluate(() => ({
      timeOrigin: performance.timeOrigin,
      workers: (window as unknown as Window & { gitnaWorkerStarts: number }).gitnaWorkerStarts,
    }))
  const initial = await lifetime()
  expect(initial.workers).toBeGreaterThan(0)
  await switchFolderWithKeyboard(page, app.repo, nextRepo)
  await expect(page).toHaveTitle('persistent-folder - Gitna')
  await expect
    .poll(() =>
      page.locator('diffs-container').evaluate((element) => element.shadowRoot?.textContent ?? ''),
    )
    .toContain('PERSISTENT_DESTINATION_DIFF')
  expect(await lifetime()).toEqual(initial)

  await page.goBack()
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
  expect(await lifetime()).toEqual(initial)
  await page.goForward()
  await expect(page).toHaveTitle('persistent-folder - Gitna')
  expect(await lifetime()).toEqual(initial)

  const repositoryHeader = page.locator('[data-section="repository"]')
  if ((await repositoryHeader.getAttribute('aria-expanded')) === 'false') {
    await repositoryHeader.click()
  }
  await page
    .locator('#gitna-repository-tree__tree')
    .getByRole('treeitem', {
      name: 'next.txt',
      exact: true,
    })
    .click()
  const editor = page.getByRole('textbox', { name: 'next.txt' })
  await editor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('unsaved destination draft')
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { gitnaGutterWorkerStarts: number }).gitnaGutterWorkerStarts,
      ),
    )
    .toBe(1)
  const editingLifetime = await lifetime()
  expect(editingLifetime).toEqual({ ...initial, workers: initial.workers + 1 })
  const destinationURL = page.url()
  await page.evaluate(() => {
    const link = document.createElement('a')
    link.href = '#review-section'
    link.textContent = 'Jump to review section'
    document.body.append(link)
  })
  await page.getByRole('link', { name: 'Jump to review section' }).click()
  await expect(page).toHaveURL(`${destinationURL}#review-section`)
  await expect(editor).toContainText('unsaved destination draft')
  expect(await lifetime()).toEqual(editingLifetime)
  await page.goBack()
  await expect(page).toHaveURL(destinationURL)
  await expect(editor).toContainText('unsaved destination draft')
  expect(await lifetime()).toEqual(editingLifetime)
  await page.evaluate(() => {
    const go = window.history.go.bind(window.history)
    window.history.go = (delta?: number) => {
      window.history.go = go
      go((delta ?? 0) + 1)
    }
  })
  const dialog = page.waitForEvent('dialog')
  const goingBack = page.goBack()
  await (await dialog).dismiss()
  await goingBack
  await expect(page).toHaveURL(destinationURL)
  await expect(editor).toContainText('unsaved destination draft')
  expect(await lifetime()).toEqual(editingLifetime)
  expect(readFileSync(join(nextRepo, 'next.txt'), 'utf8')).toBe('PERSISTENT_DESTINATION_DIFF\n')

  const leaveDialog = page.waitForEvent('dialog')
  const leaving = page.goBack()
  await (await leaveDialog).accept()
  await leaving
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
  expect(await lifetime()).toEqual(editingLifetime)

  await page.getByRole('button', { name: 'Open command palette' }).click()
  await page.getByRole('combobox', { name: 'Search files and commands' }).fill('main.txt')
  await page.getByRole('option').filter({ hasText: 'main.txt' }).first().click()
  const sourceEditor = page.getByRole('textbox', { name: 'main.txt', exact: true })
  await sourceEditor.press('Control+End')
  await page.keyboard.type('unsaved source draft')
  await expect(sourceEditor).toContainText('unsaved source draft')
  const forwardCancel = page.waitForEvent('dialog')
  const goingForward = page.goForward()
  await (await forwardCancel).dismiss()
  await goingForward
  await expect(page).toHaveURL(app.url)
  await expect(sourceEditor).toContainText('unsaved source draft')

  const forwardAccept = page.waitForEvent('dialog')
  const acceptingForward = page.goForward()
  await (await forwardAccept).accept()
  await acceptingForward
  await expect(page).toHaveURL(destinationURL)
  await expect(page).toHaveTitle('persistent-folder - Gitna')
  await expect(sourceEditor).toHaveCount(0)
})

test('persistent workers render the destination content for identical file paths and generations', async ({
  page,
  app,
}) => {
  const folders = ['same-source', 'same-destination'].map((name, index) => {
    const repo = join(dirname(app.repo), name)
    mkdirSync(repo)
    runGit(repo, 'init', '-q', '-b', 'main')
    runGit(repo, 'config', 'user.email', 'e2e@example.com')
    runGit(repo, 'config', 'user.name', 'Gitna E2E')
    writeFileSync(join(repo, 'README.md'), `original ${index}\n`)
    runGit(repo, 'add', '--', 'README.md')
    runGit(repo, 'commit', '-qm', 'initial')
    writeFileSync(join(repo, 'README.md'), `REPOSITORY_CONTENT_${index}\n`)
    return repo
  })
  await page.goto(app.url)
  await expect(page.getByRole('switch', { name: 'Amend' })).toBeEnabled()
  await switchFolderWithKeyboard(page, app.repo, folders[0]!)
  await expect(page).toHaveTitle('same-source - Gitna')
  await expect(page.locator('[data-folder-loading]')).toHaveCount(0)
  await page.reload()
  const rendered = () =>
    page.locator('diffs-container').evaluate((element) => element.shadowRoot?.textContent ?? '')
  await expect.poll(rendered).toContain('REPOSITORY_CONTENT_0')
  const origin = await page.evaluate(() => performance.timeOrigin)
  await switchFolderWithKeyboard(page, folders[0]!, folders[1]!)
  await expect(page).toHaveTitle('same-destination - Gitna')
  await expect.poll(rendered).toContain('REPOSITORY_CONTENT_1')
  await expect.poll(rendered).not.toContain('REPOSITORY_CONTENT_0')
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin)
  await page.goBack()
  await expect(page).toHaveTitle('same-source - Gitna')
  await expect.poll(rendered).toContain('REPOSITORY_CONTENT_0')
  await expect.poll(rendered).not.toContain('REPOSITORY_CONTENT_1')
  await page.goForward()
  await expect(page).toHaveTitle('same-destination - Gitna')
  await expect.poll(rendered).toContain('REPOSITORY_CONTENT_1')
  await expect.poll(rendered).not.toContain('REPOSITORY_CONTENT_0')
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin)
})

test('switching to an alias of the current folder restores the usable workbench', async ({
  page,
  app,
}) => {
  await page.goto(app.url)
  await expect(page.getByRole('switch', { name: 'Amend' })).toBeEnabled()
  const initialURL = page.url()
  await page.getByRole('combobox', { name: 'Folder path' }).fill(`${app.repo}/.`)
  await page.getByRole('button', { name: 'Switch folder' }).click()
  await expect(page.locator('[data-folder-loading]')).toHaveCount(0)
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
  await expect(page).toHaveURL(initialURL)
  await expect(page.getByRole('switch', { name: 'Amend' })).toBeEnabled()
})

test('a delayed destination snapshot restores focus when the workbench becomes usable', async ({
  page,
  app,
}) => {
  const folder = join(dirname(app.repo), 'focus-destination')
  mkdirSync(folder)
  writeFileSync(join(folder, 'note.txt'), 'destination note\n')
  await page.goto(app.url)
  await expect(page.getByRole('switch', { name: 'Amend' })).toBeEnabled()
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/focus-destination/api/v1/snapshot', async (route) => {
    await pending
    await route.continue()
  })
  try {
    await page.getByRole('combobox', { name: 'Folder path' }).fill(folder)
    await page.getByRole('button', { name: 'Switch folder' }).click()
    await expect(page.getByRole('combobox', { name: 'Folder path' })).toHaveValue(folder)
    await expect(page).toHaveURL(app.url)
    await expect(page.locator('[data-folder-loading]')).toHaveCount(0)
  } finally {
    release()
  }
  await expect(page).toHaveURL(/focus-destination\/$/)
  await expect(page.getByRole('region', { name: 'Review' })).toBeFocused()
})

test('startup keeps themed feedback visible while the workbench loads', async ({ page, app }) => {
  await page.addInitScript(() => localStorage.setItem('theme', 'dark'))
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/assets/workbench-*.js', async (route) => {
    await pending
    await route.continue()
  })
  try {
    await page.goto(app.url, { waitUntil: 'domcontentloaded' })
    const loading = page.locator('[data-startup-loading]')
    await expect(loading).toBeVisible()
    await expect(page.locator('html')).toHaveClass(/dark/)
    await expect(loading.getByRole('heading')).toHaveText(`Opening ${basename(app.repo)}`)
    await expect(loading.getByRole('status')).toHaveText('Preparing your folder…')
    await expect(loading.locator('.startup-spinner')).toHaveCSS('animation-name', 'none')
  } finally {
    release()
  }
  await expect(page.locator('[data-startup-loading], [data-folder-loading]')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Review', exact: true })).toBeVisible()
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
})

for (const failure of ['blocked', 'timed out'] as const) {
  test(`diffs remain usable when the worker is ${failure}`, async ({ page, app }) => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route('**/assets/worker-*.js', async (route) => {
      if (failure === 'timed out') await pending
      await route.abort().catch(() => undefined)
    })
    try {
      await page.goto(app.url)
      await expect(page.locator('[data-line]').filter({ hasText: 'unstaged change' })).toBeVisible({
        timeout: 20_000,
      })
      await expect(
        page.getByRole('button', { name: 'Stage file modified.txt', exact: true }),
      ).toBeEnabled()
      await expect(page.getByRole('heading', { name: 'Streaming diff' })).toHaveCount(0)
    } finally {
      release()
    }
  })
}

test('worker fallback preserves the selected theme in diffs and editable files', async ({
  page,
  app,
}) => {
  writeFileSync(join(app.repo, 'theme.js'), 'export const answer = 42;\n')
  await page.addInitScript(() => {
    localStorage.setItem('theme', 'dark')
    localStorage.setItem('diffshub-dark-theme', 'github-dark')
  })
  await page.route('**/assets/worker-*.js', (route) => route.abort())
  await page.goto(app.url)
  const line = page.locator('[data-line]').filter({ hasText: 'export const answer = 42;' }).first()
  await expect(line).toBeVisible({ timeout: 20_000 })
  const renderedBackground = () =>
    page
      .locator('diffs-container')
      .filter({ has: line })
      .evaluate((element) => getComputedStyle(element).getPropertyValue('--diffs-dark-bg').trim())
  await expect.poll(renderedBackground).toBe('#24292e')
  await page.getByRole('button', { name: 'Stage file theme.js', exact: true }).click()
  await expect.poll(() => runGit(app.repo, 'diff', '--cached', '--name-only')).toContain('theme.js')
  await page.locator('[data-section="repository"]').click()
  await page
    .locator('#gitna-repository-tree__tree')
    .getByRole('treeitem', { name: 'theme.js', exact: true })
    .click()
  await expect(page.getByRole('textbox', { name: 'theme.js', exact: true })).toBeVisible()
  await expect(line).toBeVisible()
  await expect.poll(renderedBackground).toBe('#24292e')
})

test('workbench load failure offers recovery instead of an empty screen', async ({ page, app }) => {
  await page.route('**/assets/workbench-*.js', (route) => route.abort())
  await page.goto(app.url)
  const loading = page.locator('[data-startup-loading]')
  await expect(loading).toBeVisible()
  await expect(loading).toHaveAttribute('aria-busy', 'false')
  await expect(loading.getByRole('alert')).toHaveText('Could not load Gitna. Reload to try again.')
  await expect(loading.getByRole('link', { name: 'Reload Gitna' })).toBeVisible()
  await page.unroute('**/assets/workbench-*.js')
  await loading.getByRole('link', { name: 'Reload Gitna' }).click()
  await expect(page.getByRole('region', { name: 'Review', exact: true })).toBeVisible()
})

test('a stale folder switch cannot replace the current status or error', async ({ page, app }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(`${app.url}?trace-startup=1`)
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)
  await page.getByRole('button', { name: 'Theme settings' }).click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.keyboard.press('Escape')
  const originalTitle = await page.title()
  const pathInput = page.getByRole('combobox', { name: 'Folder path' })
  const longName = `folder-${'long-name-'.repeat(20)}`
  const target = join(dirname(app.repo), longName)
  let releaseRequest!: () => void
  const release = new Promise<void>((resolve) => {
    releaseRequest = resolve
  })
  let transitionVisibleAtRequest = false
  let startupRecordedBeforeRequest = false
  await page.route('**/api/v1/folder', async (route) => {
    transitionVisibleAtRequest ||= (await page.locator('[data-folder-loading]').count()) === 1
    startupRecordedBeforeRequest = await page.evaluate(() => {
      const raw = sessionStorage.getItem('gitna:switch-start')
      if (raw == null) return false
      const marker = JSON.parse(raw) as { startedAt?: unknown }
      return typeof marker.startedAt === 'number' && marker.startedAt <= Date.now()
    })
    await release
    await route
      .fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'folder is unavailable' }),
      })
      .catch(() => undefined)
  })

  await pathInput.fill(target)
  await page.getByRole('button', { name: 'Switch folder' }).click()
  await expect(page.locator('[data-folder-loading]')).toHaveCount(0)
  await expect(page).toHaveTitle(originalTitle)
  expect(transitionVisibleAtRequest).toBe(false)
  await expect.poll(() => startupRecordedBeforeRequest).toBe(true)

  const replacementName = 'replacement-folder'
  const replacementTarget = join(dirname(app.repo), replacementName)
  const replacement = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/v1/folder') &&
      request.postData()?.includes(replacementName) === true,
  )
  await pathInput.fill(replacementTarget)
  await page.getByRole('button', { name: 'Switch folder' }).click()
  await replacement
  releaseRequest()
  await expect(page.locator('[data-folder-loading]')).toHaveCount(0)
  await expect(page).toHaveTitle(originalTitle)
  await expect(page.getByRole('button', { name: 'Switch folder' })).toBeFocused()
  await expect(page.getByRole('alert')).toContainText(
    `Could not open ${replacementName}: folder is unavailable`,
  )
  await expect(pathInput).toHaveValue(replacementTarget)
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('gitna:switch-start')))
    .toBeNull()

  await expect
    .poll(
      () => page.evaluate(() => performance.getEntriesByType('mark').map((entry) => entry.name)),
      { timeout: 30_000 },
    )
    .toEqual(
      expect.arrayContaining([
        'gitna:mount',
        'gitna:destination-response',
        'gitna:snapshot-ready',
        'gitna:source-control-ready',
        'gitna:explorer-ready',
        'gitna:graph-ready',
        'gitna:sse-ready',
      ]),
    )
})

test('startup diagnostics are disabled without explicit opt-in', async ({ page, app }) => {
  await page.goto(app.url)
  await expect(page.getByRole('button', { name: 'Gitna Home' })).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(() =>
        performance
          .getEntriesByType('mark')
          .map((entry) => entry.name)
          .filter((name) => name.startsWith('gitna:')),
      ),
    )
    .toEqual([])
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('gitna:switch-start')))
    .toBeNull()
})

test('stable folder routes isolate parallel browser pages', async ({ page, app }) => {
  const nextRepo = join(dirname(app.repo), 'parallel-folder')
  mkdirSync(nextRepo)
  runGit(nextRepo, 'init', '-q', '-b', 'parallel')
  runGit(nextRepo, 'config', 'user.email', 'e2e@example.com')
  runGit(nextRepo, 'config', 'user.name', 'Gitna E2E')
  writeFileSync(join(nextRepo, 'parallel.txt'), 'parallel folder\n')
  runGit(nextRepo, 'add', '--', 'parallel.txt')
  runGit(nextRepo, 'commit', '-qm', 'parallel folder')

  await page.goto(app.url)
  const initialUrl = page.url()
  expect(new URL(initialUrl).pathname).toMatch(/\/g\/[^/]+\/repo\/$/)
  await switchFolderWithKeyboard(page, app.repo, nextRepo)
  await expect(page).toHaveTitle(`${basename(nextRepo)} - Gitna`)
  const nextUrl = page.url()
  expect(nextUrl).not.toBe(initialUrl)
  expect(new URL(nextUrl).pathname).toMatch(/\/parallel-folder\/$/)

  const originalPage = await page.context().newPage()
  try {
    await originalPage.goto(initialUrl)
    await expect(originalPage).toHaveTitle(`${basename(app.repo)} - Gitna`)
    const [nextRoot, originalRoot] = await Promise.all([
      page.evaluate(
        async () => ((await (await fetch('api/v1/snapshot')).json()) as { root: string }).root,
      ),
      originalPage.evaluate(
        async () => ((await (await fetch('api/v1/snapshot')).json()) as { root: string }).root,
      ),
    ])
    expect(nextRoot).toBe(nextRepo)
    expect(originalRoot).toBe(app.repo)

    await Promise.all([page.reload(), originalPage.reload()])
    await expect(page).toHaveTitle(`${basename(nextRepo)} - Gitna`)
    await expect(originalPage).toHaveTitle(`${basename(app.repo)} - Gitna`)
  } finally {
    await originalPage.close()
  }
})

test('header folder switcher keeps keyboard navigation visible', async ({ page, app }) => {
  const recent = Array.from({ length: 20 }, (_, index) => ({
    path: `/tmp/recent-parent-${index.toString().padStart(2, '0')}/folder-${index.toString().padStart(2, '0')}`,
    name: `folder-${index.toString().padStart(2, '0')}`,
    repository: index % 2 === 0,
    lastOpened: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
  }))
  await page.route('**/api/v1/folders', async (route) => {
    await route.fulfill({
      json: {
        current: {
          path: app.repo,
          name: basename(app.repo),
          repository: true,
          lastOpened: new Date(Date.UTC(2026, 0, 21)).toISOString(),
        },
        recent,
      },
    })
  })

  const foldersResponse = page.waitForResponse('**/api/v1/folders')
  await page.goto(app.url)
  await foldersResponse
  const folderPath = page.getByRole('combobox', { name: 'Folder path' })
  await expect(folderPath).toHaveValue(app.repo)
  await page.mouse.move(0, 0)
  await folderPath.focus()
  const listbox = page.getByRole('listbox', { name: 'Recent folders' })
  await expect(listbox).toBeVisible()
  for (let index = 0; index < 15; index += 1) {
    await page.keyboard.press('ArrowDown')
    await expect(folderPath).toHaveAttribute(
      'aria-activedescendant',
      `gitna-folder-location-suggestions-${index}`,
    )
  }

  const activeOption = listbox.getByRole('option').nth(14)
  await expect(activeOption).toHaveAttribute('aria-selected', 'true')
  const [listboxBounds, optionBounds] = await Promise.all([
    listbox.boundingBox(),
    activeOption.boundingBox(),
  ])
  expect(listboxBounds).not.toBeNull()
  expect(optionBounds).not.toBeNull()
  expect(optionBounds!.y).toBeGreaterThanOrEqual(listboxBounds!.y)
  expect(optionBounds!.y + optionBounds!.height).toBeLessThanOrEqual(
    listboxBounds!.y + listboxBounds!.height + 1,
  )
})

test('repository count caps its badge while preserving the exact hover total', async ({
  page,
  app,
}) => {
  await page.route('**/api/v1/files/count?*', async (route) => {
    const generation = Number(new URL(route.request().url()).searchParams.get('generation'))
    await route.fulfill({ json: { generation, total: 1_234_567 } })
  })

  await page.goto(app.url)

  const repositoryHeader = page.locator('[data-section="repository"]')
  await expect(repositoryHeader).toHaveAccessibleName(`${basename(app.repo)} 999999+`)
  await expect(repositoryHeader.locator('.section-count')).toHaveAttribute(
    'title',
    '1234567 files in Repository',
  )
})

test('repository count stays stable during a background refresh', async ({ page, app }) => {
  let countRequests = 0
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve
  })
  await page.route('**/api/v1/files/count?*', async (route) => {
    countRequests += 1
    if (countRequests > 1) await refreshGate
    const generation = Number(new URL(route.request().url()).searchParams.get('generation'))
    await route.fulfill({ json: { generation, total: 59 } })
  })

  await page.goto(app.url)
  const repositoryHeader = page.locator('[data-section="repository"]')
  const repositoryCount = repositoryHeader.locator('.section-count')
  await expect(repositoryCount).toHaveText('59')
  await expect(repositoryCount).toHaveAttribute('title', '59 files in Repository')
  const initialGeneration = await page.evaluate(async () => {
    const response = await fetch('api/v1/snapshot')
    return ((await response.json()) as { generation: number }).generation
  })

  writeFileSync(join(app.repo, 'main.txt'), 'external refresh\n')
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const response = await fetch('api/v1/snapshot')
        return ((await response.json()) as { generation: number }).generation
      }),
    )
    .toBeGreaterThan(initialGeneration)
  await expect(page.getByText('external refresh', { exact: true })).toBeVisible()
  expect(countRequests).toBe(1)
  await expect(repositoryCount).toHaveText('59')
  await expect(repositoryCount).toHaveAttribute('title', '59 files in Repository')

  writeFileSync(join(app.repo, 'created.txt'), 'created\n')
  await expect.poll(() => countRequests).toBeGreaterThan(1)
  await expect(repositoryCount).toHaveText('59')
  await expect(repositoryCount).toHaveAttribute(
    'title',
    'Last known: 59 files in Repository. Refreshing exact count.',
  )
  await expect(page.getByText('Refreshing files…', { exact: true })).toHaveCount(0)
  const explorerRefresh = page.getByRole('button', { name: 'Refresh Explorer' })
  await expect(explorerRefresh).toBeEnabled()
  await expect(explorerRefresh.locator('svg')).not.toHaveClass(/animate-spin/)

  releaseRefresh()
  await expect(repositoryCount).toHaveAttribute('title', '59 files in Repository')
  await expect(
    page.getByRole('button', { name: 'Refresh Explorer' }).locator('svg'),
  ).not.toHaveClass(/animate-spin/)
})

test('command palette searches complete paths and runs workbench commands', async ({
  page,
  app,
}) => {
  const eagerExplorerRequests: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname.endsWith('/api/v1/files')) eagerExplorerRequests.push(request.url())
  })
  mkdirSync(join(app.repo, 'client'), { recursive: true })
  mkdirSync(join(app.repo, 'server', 'palette-token'), { recursive: true })
  mkdirSync(join(app.repo, 'space dir'), { recursive: true })
  mkdirSync(join(app.repo, 'node_modules', 'dependency'), { recursive: true })
  writeFileSync(join(app.repo, 'client/index.ts'), 'client\n')
  writeFileSync(join(app.repo, 'server/palette-token/index.ts'), 'server\n')
  writeFileSync(join(app.repo, 'space dir/file name.ts'), 'space\n')
  const narrowFileName = `${'very-long-prefix-'.repeat(6)}narrow-suffix.ts`
  writeFileSync(join(app.repo, narrowFileName), 'narrow\n')
  writeFileSync(join(app.repo, 'package.json'), '{}\n')
  writeFileSync(join(app.repo, '.gitattributes'), '* text=auto\n')
  writeFileSync(join(app.repo, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(app.repo, 'node_modules/dependency/package.json'), '{}\n')

  const searchRequests = new Map<string, number>()
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (!url.pathname.endsWith('/api/v1/files/search')) return
    const query = url.searchParams.get('q') ?? ''
    searchRequests.set(query, (searchRequests.get(query) ?? 0) + 1)
  })

  const countResponse = page.waitForResponse(async (response) => {
    const url = new URL(response.url())
    if (!url.pathname.endsWith('/api/v1/files/count') || response.status() !== 200) return false
    return (await response.finished()) == null
  })
  await page.goto(app.url)
  const exactRepositoryTotal = ((await (await countResponse).json()) as { total: number }).total
  expect(eagerExplorerRequests).toEqual([])
  await expect(page.locator('[data-section="repository"]')).toHaveAccessibleName(
    `${basename(app.repo)} ${exactRepositoryTotal}`,
  )
  const paletteTrigger = page.getByRole('button', { name: 'Open command palette' })
  await expect(paletteTrigger).toBeVisible()
  await paletteTrigger.click()

  const palette = page.getByRole('dialog', { name: 'Command palette' })
  const search = palette.getByRole('combobox', { name: 'Search files and commands' })
  const paletteResults = palette.getByRole('listbox', { name: 'Files' })
  await expect(palette).toBeVisible()
  await expect(palette).toHaveCSS('box-shadow', 'none')
  await expect(paletteResults).toHaveClass(/list-scrollbar/)
  await expect(search).toBeFocused()
  await search.fill('file name')
  const spacedFile = palette.getByRole('option', { name: /file name\.ts/ })
  await expect(spacedFile).toBeVisible()
  await expect(spacedFile.locator('[data-palette-file-icon]')).toHaveAttribute(
    'data-icon-token',
    /.+/,
  )
  if (process.env.GITNA_CAPTURE_REVIEW_FIXES) {
    await page.screenshot({ path: '/tmp/gitna-palette-file-icons.png', fullPage: true })
  }
  const activeDescendant = await search.getAttribute('aria-activedescendant')
  expect(activeDescendant).not.toMatch(/\s/)
  await expect(spacedFile).toHaveAttribute('id', activeDescendant!)
  const fileLabel = spacedFile.locator('[data-palette-file-label]')
  await expect(fileLabel).toHaveCSS('display', 'flex')
  const spacedMatches = spacedFile.locator('[data-palette-match]')
  await expect.poll(async () => (await spacedMatches.allTextContents()).join('')).toBe('filename')
  await expect(spacedFile.locator('[data-palette-match]').first()).toHaveCSS(
    'text-decoration-line',
    'none',
  )
  await expect(spacedFile.locator('[data-palette-match]').first()).toHaveClass(
    /gitna-list-highlight/,
  )
  // A matching result may arrive before the progressive index has finished.
  await expect(palette.getByRole('listbox', { name: 'Files' })).toHaveAttribute(
    'aria-busy',
    'false',
  )
  const settledFileNameRequests = searchRequests.get('file name') ?? 0
  await page.waitForTimeout(700)
  expect(searchRequests.get('file name') ?? 0).toBe(settledFileNameRequests)

  await search.fill('.git')
  for (const fileName of ['.gitattributes', '.gitignore']) {
    const option = palette.getByRole('option', {
      name: `${fileName} ${basename(app.repo)}/`,
      exact: true,
    })
    const name = option.locator('[data-palette-file-name]')
    await expect(name).toHaveText(fileName)
    await expect(name.locator('[data-palette-file-name-prefix]')).toHaveCount(0)
    await expect(name.locator('[data-palette-file-name-suffix]')).toHaveCount(0)
  }

  const originalViewport = page.viewportSize()
  await page.setViewportSize({ width: 360, height: 720 })
  await search.fill('narrow-suffix')
  const narrowFile = palette.getByRole('option', { name: new RegExp(narrowFileName) })
  await expect(narrowFile).toBeVisible()
  const narrowName = narrowFile.locator('[data-palette-file-name]')
  const truncation = await narrowName.evaluate((element) => {
    const prefix = element.querySelector<HTMLElement>('[data-palette-file-name-prefix]')!
    const suffix = element.querySelector<HTMLElement>('[data-palette-file-name-suffix]')!
    const parentBox = element.getBoundingClientRect()
    const suffixBox = suffix.getBoundingClientRect()
    return {
      prefixClientWidth: prefix.clientWidth,
      prefixScrollWidth: prefix.scrollWidth,
      suffixRight: suffixBox.right,
      suffixWidth: suffixBox.width,
      parentRight: parentBox.right,
      parentWidth: parentBox.width,
    }
  })
  expect(truncation.prefixScrollWidth).toBeGreaterThan(truncation.prefixClientWidth)
  expect(truncation.suffixRight).toBeLessThanOrEqual(truncation.parentRight + 1)
  expect(truncation.suffixWidth).toBeLessThanOrEqual(truncation.parentWidth / 2 + 1)
  if (originalViewport != null) await page.setViewportSize(originalViewport)

  let progressiveRequests = 0
  const progressiveRoute = async (route: import('@playwright/test').Route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('q') !== 'progressive') {
      await route.continue()
      return
    }
    progressiveRequests += 1
    await route.fulfill({
      json:
        progressiveRequests === 1
          ? { generation: 1_000_000, results: [], complete: false }
          : {
              generation: 1_000_000,
              results: [
                {
                  path: 'client/index.ts',
                  name: 'index.ts',
                  parent: 'client',
                  matchIndices: [7, 8, 9],
                  duplicateName: false,
                },
              ],
              complete: true,
            },
    })
  }
  await page.route('**/api/v1/files/search?*', progressiveRoute)
  await search.fill('progressive')
  await expect(palette.getByText('No files match.', { exact: true })).toHaveCount(0)
  const progressiveFile = palette.getByRole('option', { name: /index\.ts client/ })
  await expect(progressiveFile).toBeVisible()
  const progressiveHighlights = progressiveFile.locator('[data-palette-match]')
  await expect(progressiveHighlights).toHaveText(['ind'])
  expect(progressiveRequests).toBeGreaterThanOrEqual(2)
  await page.unroute('**/api/v1/files/search?*', progressiveRoute)

  let releasePackageSearch!: () => void
  const packageSearchGate = new Promise<void>((resolve) => {
    releasePackageSearch = resolve
  })
  await page.route('**/api/v1/files/search?*', async (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('q') === 'package.json') await packageSearchGate
    await route.continue()
  })
  await expect(progressiveFile).toHaveCSS('opacity', '1')
  const previousResultBackground = await progressiveFile.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  )
  await search.fill('package.json')
  await expect(progressiveFile).toBeVisible()
  await expect(progressiveFile).toHaveAttribute('aria-disabled', 'true')
  // Keep retained results visually steady while the next search is pending.
  await expect(progressiveFile).toHaveCSS('opacity', '1')
  await expect(progressiveFile).toHaveCSS('background-color', previousResultBackground)
  await expect(progressiveHighlights).toHaveText(['ind'])
  await search.press('Enter')
  await expect(palette).toBeVisible()
  await expect(palette.getByText('No files match.', { exact: true })).toHaveCount(0)
  await expect.poll(() => searchRequests.get('package.json') ?? 0).toBe(1)
  await page.waitForTimeout(600)
  expect(searchRequests.get('package.json') ?? 0).toBe(1)
  releasePackageSearch()
  const rootPackage = palette.getByRole('option').first()
  await expect(rootPackage).toHaveAccessibleName(
    new RegExp(`package\\.json ${basename(app.repo)}/`),
  )
  const packageMatches = rootPackage.locator('[data-palette-file-name] [data-palette-match]')
  await expect
    .poll(async () => (await packageMatches.allTextContents()).join(''))
    .toBe('package.json')
  await expect(rootPackage.locator('[data-palette-file-parent] [data-palette-match]')).toHaveCount(
    0,
  )

  const failedSearchRoute = async (route: import('@playwright/test').Route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('q') !== 'failed-search') {
      await route.continue()
      return
    }
    await route.fulfill({ status: 500, json: { error: 'forced search failure' } })
  }
  await page.route('**/api/v1/files/search?*', failedSearchRoute)
  await search.fill('failed-search')
  await expect(rootPackage).toBeVisible()
  await expect(rootPackage).toHaveAttribute('aria-disabled', 'true')
  await expect(rootPackage).toHaveCSS('opacity', '1')
  await expect(palette.getByRole('alert')).toContainText('Could not search files')
  await expect(palette.getByRole('alert')).toContainText('forced search failure')
  await page.waitForTimeout(600)
  expect(searchRequests.get('failed-search') ?? 0).toBe(1)
  await page.unroute('**/api/v1/files/search?*', failedSearchRoute)

  await search.fill('dependency/package')
  const ignoredPackage = palette.getByRole('option', {
    name: /package\.json node_modules\/dependency/,
  })
  await expect(ignoredPackage).toBeVisible()
  const excludeIgnored = palette.getByRole('button', { name: 'Exclude Ignored Files' })
  await excludeIgnored.click()
  await expect(palette.getByRole('button', { name: 'Include Ignored Files' })).toBeVisible()
  await expect(palette.getByText('No files match.', { exact: true })).toBeVisible()
  await palette.getByRole('button', { name: 'Include Ignored Files' }).click()
  await expect(ignoredPackage).toBeVisible()

  await search.fill('palette-token index')
  const serverFile = palette.getByRole('option', {
    name: /index\.ts server\/palette-token/,
  })
  await expect(serverFile).toBeVisible()
  await expect(serverFile).toHaveAttribute('aria-selected', 'true')
  await search.press('Enter')
  await expect(palette).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'server/palette-token/index.ts' })).toBeVisible()

  const editor = page.getByRole('textbox', { name: 'server/palette-token/index.ts' })
  await editor.focus()
  await page.keyboard.press('Control+k')
  await expect(palette).toBeVisible()
  await expect(search).toBeFocused()
  await page.keyboard.press('Control+k')
  await expect(palette).toHaveCount(0)

  await paletteTrigger.focus()
  await page.keyboard.press('Control+Shift+k')
  await expect(palette).toHaveCount(0)
  await page.keyboard.press('Control+k')
  await expect(palette).toBeVisible()
  await search.fill('>toggle diff layout')
  const toggleLayout = palette.getByRole('option', { name: /Toggle Diff Layout/ })
  await expect(toggleLayout).toBeVisible()
  await expect(
    toggleLayout.locator('[data-palette-command-icon="toggle-diff-layout"] svg'),
  ).toHaveCount(1)
  await search.fill('>')
  const openFolderCommand = palette.getByRole('option', { name: /^Open Folder/ })
  const homeCommand = palette.getByRole('option', { name: /^Gitna Home/ })
  await expect(
    openFolderCommand.locator('[data-palette-command-icon="open-folder"] svg'),
  ).toHaveCount(1)
  await expect(homeCommand.locator('[data-palette-command-icon="home"] svg')).toHaveCount(1)
  if (process.env.GITNA_CAPTURE_REVIEW_FIXES) {
    await page.screenshot({ path: '/tmp/gitna-palette-command-icons.png', fullPage: true })
  }
  expect(
    await openFolderCommand
      .locator('[data-palette-command-icon] svg')
      .evaluate((icon) => icon.innerHTML),
  ).not.toBe(
    await homeCommand.locator('[data-palette-command-icon] svg').evaluate((icon) => icon.innerHTML),
  )
  await search.fill('>toggle diff layout')
  await search.press('End')
  await search.press('Home')
  await expect(toggleLayout).toHaveAttribute('aria-selected', 'true')
  await search.press('Enter')
  await expect(page.getByRole('button', { name: 'Switch to split view' })).toBeVisible()
})

test('command palette keeps busy mutations discoverable with a refusal reason', async ({
  page,
  app,
}) => {
  let releaseStage!: () => void
  let markStageStarted!: () => void
  const stageStarted = new Promise<void>((resolve) => {
    markStageStarted = resolve
  })
  const stageReleased = new Promise<void>((resolve) => {
    releaseStage = resolve
  })
  let stageRequests = 0
  await page.route('**/api/v1/operations?op=stage', async (route) => {
    stageRequests += 1
    markStageStarted()
    await stageReleased
    await route.continue()
  })

  await page.goto(app.url)
  await page
    .locator('#gitna-unstaged-tree__tree')
    .getByRole('treeitem', { name: 'modified.txt', exact: true })
    .click()
  const response = page.waitForResponse((candidate) =>
    candidate.url().endsWith('/api/v1/operations?op=stage'),
  )
  await page.getByRole('button', { name: 'Stage file modified.txt' }).click()
  await stageStarted

  try {
    const changesTree = page.locator('#gitna-unstaged-tree__tree')
    const stagedTree = page.locator('#gitna-staged-tree__tree')
    const busyModifiedRow = changesTree.getByRole('treeitem', {
      name: 'modified.txt',
      exact: true,
    })
    await busyModifiedRow.hover()
    const unavailableStageRow = changesTree.getByRole('button', {
      name: /Stage modified\.txt — Another operation is in progress/,
    })
    const unavailableDiscardRow = changesTree.getByRole('button', {
      name: /Discard changes in modified\.txt — Another operation is in progress/,
    })
    await expect(unavailableStageRow).toBeDisabled()
    await expect(unavailableStageRow).toHaveAttribute('title', /Another operation is in progress/)
    await expect(unavailableDiscardRow).toBeDisabled()
    await expect(unavailableDiscardRow).toHaveAttribute('title', /Another operation is in progress/)
    await unavailableStageRow.click({ force: true })
    await unavailableDiscardRow.click({ force: true })
    const busyStagedRow = stagedTree.getByRole('treeitem', { name: 'staged.txt', exact: true })
    await busyStagedRow.hover()
    const unavailableUnstageRow = stagedTree.getByRole('button', {
      name: /Unstage staged\.txt — Another operation is in progress/,
    })
    await expect(unavailableUnstageRow).toBeDisabled()
    await expect(unavailableUnstageRow).toHaveAttribute('title', /Another operation is in progress/)
    await unavailableUnstageRow.click({ force: true })
    expect(stageRequests).toBe(1)

    await page.getByRole('button', { name: 'Open command palette' }).click()
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    const search = palette.getByRole('combobox', { name: 'Search files and commands' })
    await search.fill('>stage current file')
    const unavailableStage = palette.getByRole('option', { name: /Stage Current File/ })
    await expect(unavailableStage).toBeVisible()
    await expect(unavailableStage).toHaveAttribute('aria-disabled', 'true')
    await expect(unavailableStage).toContainText('Another operation is in progress')
    const paletteQuery = await search.inputValue()
    const paletteSelection = await search.getAttribute('aria-activedescendant')

    const unavailableStageBounds = await unavailableStage.boundingBox()
    expect(unavailableStageBounds).not.toBeNull()
    await page.mouse.click(
      unavailableStageBounds!.x + unavailableStageBounds!.width / 2,
      unavailableStageBounds!.y + unavailableStageBounds!.height / 2,
    )
    await expect(search).toBeFocused()
    await expect(search).toHaveValue(paletteQuery)
    await expect(search).toHaveAttribute('aria-activedescendant', paletteSelection ?? '')
    await expect(palette.getByRole('status')).toContainText('Another operation is in progress')
    expect(stageRequests).toBe(1)

    await search.press('Enter')
    await expect(search).toBeFocused()
    await expect(search).toHaveValue(paletteQuery)
    await expect(search).toHaveAttribute('aria-activedescendant', paletteSelection ?? '')
    expect(stageRequests).toBe(1)
  } finally {
    releaseStage()
  }
  await response
})

test('dispatched mutation loss stays unknown until acknowledged', async ({ page, app }) => {
  await page.route('**/api/v1/operations?op=stage', async (route) => {
    await route.abort('failed')
  })
  await page.goto(app.url)
  await expect(page.getByRole('region', { name: 'Review' })).toBeVisible({
    timeout: 20_000,
  })
  await page
    .locator('#gitna-unstaged-tree__tree')
    .getByRole('treeitem', {
      name: 'modified.txt',
      exact: true,
    })
    .click()
  await page.getByRole('button', { name: 'Stage file modified.txt' }).click()
  const unknown = page.getByRole('alert').filter({ hasText: 'outcome is unknown' })
  await expect(unknown).toBeVisible()
  await expect(unknown).toContainText('Inspect the repository before repeating the action')
  await unknown.getByRole('button', { name: 'Acknowledge' }).click()
  await expect(unknown).toHaveCount(0)
})

test('Astra failed refresh recovery updates already-rendered headers without remounting the editor', async ({
  page,
  app,
}) => {
  test.setTimeout(120_000)
  await page.goto(app.url)
  await page.locator('[data-section="repository"]').click()

  const repositoryTree = page.locator('#gitna-repository-tree__tree')
  const expectedDiskContents = 'main branch\n Astra draft while reconciling'
  await repositoryTree.getByRole('treeitem', { name: 'main.txt', exact: true }).click()
  const editor = page.getByRole('textbox', { name: 'main.txt' })
  await expect(editor).toBeVisible()
  const connection = page.locator('span[data-connection-state]')
  await expect(connection).toHaveAttribute('data-connection-state', 'connected', {
    timeout: 20_000,
  })
  const announcement = connection.locator('[data-connection-announcement]')
  await expect(announcement).toHaveCount(1)
  const announcementHandle = await announcement.elementHandle()
  expect(announcementHandle).not.toBeNull()
  await editor.click()
  await page.keyboard.press('Control+End')
  const cleanEditorValue = (await editor.textContent()) ?? ''
  await page.keyboard.type(' Astra draft')
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeEnabled()
  await expect(editor).toBeFocused()

  const editorHandle = await editor.elementHandle()
  expect(editorHandle).not.toBeNull()
  await editorHandle!.evaluate((element) => {
    ;(window as Window & { __astraEditor?: Element }).__astraEditor = element
  })
  const readEditorState = () =>
    editor.evaluate((element) => {
      const editorRoot = element.shadowRoot ?? element
      const editable =
        (element.matches('textarea, input, [contenteditable="true"]')
          ? element
          : editorRoot.querySelector<HTMLElement>(
              'textarea, input, [contenteditable="true"], [role="textbox"]',
            )) ?? element
      let active: Element | null = document.activeElement
      while (active?.shadowRoot?.activeElement != null) {
        active = active.shadowRoot.activeElement
      }
      const rootNode = active?.getRootNode()
      const value =
        'value' in editable
          ? String((editable as HTMLTextAreaElement | HTMLInputElement).value)
          : (editable.textContent ?? '')
      if (editable instanceof HTMLTextAreaElement || editable instanceof HTMLInputElement) {
        const start = editable.selectionStart ?? 0
        const end = editable.selectionEnd ?? start
        return {
          value,
          focused: active === element || active === editable || element.contains(active),
          selection: {
            text: value.slice(start, end),
            start,
            end,
            visible: end > start,
          },
        }
      }
      const selection =
        rootNode != null &&
        'getSelection' in rootNode &&
        typeof rootNode.getSelection === 'function'
          ? rootNode.getSelection()
          : window.getSelection()
      return {
        value,
        focused: active === element || active === editable || element.contains(active),
        selection:
          selection == null
            ? null
            : {
                text: selection.toString(),
                anchorOffset: selection.anchorOffset,
                focusOffset: selection.focusOffset,
                anchorText: selection.anchorNode?.textContent ?? null,
                focusText: selection.focusNode?.textContent ?? null,
                visible: !selection.isCollapsed,
              },
      }
    })
  const stateBeforeRefresh = await readEditorState()
  let stateDuringRefresh = stateBeforeRefresh
  const saveReason = page.locator('#gitna-action-reason-main-txt')
  const expectedReason =
    'Refreshing backend state. Wait for refresh to complete. Refresh failed for test Refresh to retry.'

  let releaseSnapshot!: () => void
  let markSnapshotRequested!: () => void
  const snapshotGate = new Promise<void>((resolve) => {
    releaseSnapshot = resolve
  })
  const snapshotRequested = new Promise<void>((resolve) => {
    markSnapshotRequested = resolve
  })
  let snapshotHeld = false
  let failSnapshot = true
  await page.route('**/api/v1/snapshot', async (route) => {
    if (failSnapshot && route.request().method() === 'GET') {
      failSnapshot = false
      await route.fulfill({ status: 500, json: { error: 'Refresh failed for test' } })
      return
    }
    if (!snapshotHeld && route.request().method() === 'GET') {
      snapshotHeld = true
      markSnapshotRequested()
      await snapshotGate
    }
    await route.continue()
  })

  const putRequests: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().endsWith('/api/v1/worktree/file')) {
      putRequests.push(request.postData() ?? '')
    }
  })

  writeFileSync(join(app.repo, 'astra-trigger.txt'), 'trigger native SSE\n')
  try {
    await snapshotRequested
    await expect(connection).toHaveAttribute('data-connection-state', 'reconciling')
    await expect(announcement).toContainText('Refreshing backend state')
    expect(
      await announcement.evaluate((element, original) => element === original, announcementHandle),
    ).toBe(true)
    await expect(editor).toBeFocused()
    expect(await readEditorState()).toEqual(stateBeforeRefresh)

    await page.keyboard.press('Control+End')
    await page.keyboard.type(' while reconciling')
    await expect(editor).toContainText(' while reconciling')
    // Let the frame-based editor finish committing the last input before
    // establishing a selection that must survive the backend refresh.
    await editor.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    // Establish the range through real keyboard input, not a programmatic DOM
    // Range: this exercises Pierre's native selection ownership.
    await page.keyboard.press('Shift+ArrowLeft')
    // Pierre renders its semantic range separately from Chromium's collapsed
    // native caret. Check that range, then prove its contents by replacement.
    const selectionRange = page.locator('[data-selection-range]')
    await expect(selectionRange).toBeVisible()
    stateDuringRefresh = await readEditorState()
    expect(stateDuringRefresh.value.endsWith('reconciling')).toBe(true)
    await expect(save).toBeDisabled()
    await expect(saveReason).toBeVisible()
    await expect(saveReason).toHaveText(expectedReason)
    await page.keyboard.press('Control+s')
    expect(putRequests).toHaveLength(0)
  } finally {
    releaseSnapshot()
  }
  await expect(connection).toHaveAttribute('data-connection-state', 'connected', {
    timeout: 20_000,
  })
  await expect(announcement).toHaveText('Backend connection restored.')
  expect(
    await announcement.evaluate((element, original) => element === original, announcementHandle),
  ).toBe(true)
  await expect(save).toBeEnabled({ timeout: 20_000 })
  await expect(saveReason).toHaveCount(0)
  expect(await editorHandle!.evaluate((element) => element.isConnected)).toBe(true)
  // This is the regression proof: assert the actual editor still owns focus
  // before any later explicit focus used for undo/redo.
  await expect(editor).toBeFocused()
  const stateAfterRefresh = await readEditorState()
  await expect(page.locator('[data-selection-range]')).toBeVisible()
  const selectedTextAfterRefresh = 'g'
  // This black-box replacement is deliberately performed before any refocus:
  // if Pierre retained the semantic user range, it replaces that exact range.
  await page.keyboard.type('X')
  const stateAfterReplacement = await readEditorState()
  await page.keyboard.press('Control+z')
  await expect.poll(async () => (await readEditorState()).value).toBe(stateDuringRefresh.value)
  expect(stateAfterReplacement.value).toBe(
    `${stateDuringRefresh.value.slice(0, -selectedTextAfterRefresh!.length)}X`,
  )
  expect(stateAfterRefresh).toMatchObject({
    value: stateDuringRefresh.value,
    focused: true,
  })
  expect(stateAfterRefresh.selection).toEqual(stateDuringRefresh.selection)
  expect(
    await editorHandle!.evaluate(
      (element) => (window as Window & { __astraEditor?: Element }).__astraEditor === element,
    ),
  ).toBe(true)

  // Undo and redo on the same mounted editor prove its history survived the refresh.
  await page.keyboard.press('Control+z')
  await expect.poll(async () => (await readEditorState()).value).toBe(cleanEditorValue)
  await page.keyboard.press('Control+Shift+z')
  await expect.poll(async () => (await readEditorState()).value).toBe(stateDuringRefresh.value)

  const saveResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().endsWith('/api/v1/worktree/file'),
  )
  await save.click()
  const savedResponse = await saveResponse
  expect(savedResponse.status(), await savedResponse.text()).toBe(200)
  await expect
    .poll(() => readFileSync(join(app.repo, 'main.txt'), 'utf8'))
    .toBe(expectedDiskContents)
  expect(putRequests).toHaveLength(1)

  // File and expanded hunk controls already displayed during the same live transition
  // must update their disabled reason without requiring a new item or tab.
  await page
    .locator('#gitna-unstaged-tree__tree')
    .getByRole('treeitem', { name: 'two-hunk.txt', exact: true })
    .click()
  const renderedFile = page.locator('diffs-container').filter({ hasText: 'two-hunk.txt' })
  await expect(renderedFile).toBeVisible()
  const fileAction = page.getByRole('button', {
    name: 'Stage file two-hunk.txt',
    includeHidden: true,
  })
  const hunkAction = page.getByRole('menuitem', {
    name: 'Stage hunk 1 in two-hunk.txt',
    includeHidden: true,
  })
  const openHunkActions = async () => {
    const menu = page.getByRole('button', {
      name: 'More actions for two-hunk.txt',
      includeHidden: true,
    })
    if ((await menu.getAttribute('aria-expanded')) !== 'true') await menu.click({ timeout: 1000 })
    const load = page.getByRole('menuitem', { name: 'Show hunk actions for two-hunk.txt' })
    if (await load.isVisible()) await load.click({ timeout: 1000 })
    if ((await menu.getAttribute('aria-expanded')) !== 'true') await menu.click({ timeout: 1000 })
    await expect(hunkAction).toBeEnabled({ timeout: 1000 })
  }
  await expect(openHunkActions).toPass({ timeout: 20_000 })
  await expect(fileAction).toBeEnabled()
  await expect(hunkAction).toBeEnabled()

  let releaseHunkSnapshot!: () => void
  let markHunkSnapshotRequested!: () => void
  const hunkSnapshotGate = new Promise<void>((resolve) => {
    releaseHunkSnapshot = resolve
  })
  const hunkSnapshotRequested = new Promise<void>((resolve) => {
    markHunkSnapshotRequested = resolve
  })
  let hunkSnapshotHeld = false
  let failHunkSnapshot = true
  await page.route('**/api/v1/snapshot', async (route) => {
    if (failHunkSnapshot && route.request().method() === 'GET') {
      failHunkSnapshot = false
      await route.fulfill({ status: 500, json: { error: 'Refresh failed for test' } })
      return
    }
    if (!hunkSnapshotHeld && route.request().method() === 'GET') {
      hunkSnapshotHeld = true
      markHunkSnapshotRequested()
      await hunkSnapshotGate
    }
    await route.continue()
  })
  writeFileSync(join(app.repo, 'astra-trigger-2.txt'), 'trigger second native SSE\n')
  try {
    await hunkSnapshotRequested
    await expect(connection).toHaveAttribute('data-connection-state', 'reconciling')
    await expect(fileAction).toBeDisabled()
    await expect(hunkAction).toBeDisabled()
    await expect(renderedFile.getByRole('note', { includeHidden: true })).toContainText(
      expectedReason,
    )
    await page.keyboard.press('Escape')
    const themeSettings = page.getByRole('button', { name: 'Theme settings', exact: true })
    await themeSettings.focus()
    await expect(themeSettings).toBeFocused()
    await expect(page.getByLabel('Notifications')).toHaveCount(0)
  } finally {
    releaseHunkSnapshot()
  }
  await expect(connection).toHaveAttribute('data-connection-state', 'connected', {
    timeout: 20_000,
  })
  await expect(page.getByRole('button', { name: 'Theme settings', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.locator(':focus')).toHaveCount(1)
  await expect(fileAction).toBeEnabled({ timeout: 20_000 })
  await expect(openHunkActions).toPass({ timeout: 20_000 })
  await page.keyboard.press('Escape')
  await expect(renderedFile.getByRole('note')).toHaveCount(0)

  // Background reconciliation stays silent. Outage Retry and focus behavior
  // are exercised by the native transport tests against the notification UI.
  await expect(page.getByLabel('Notifications')).toHaveCount(0)
})

test('mobile command palette describes the active Source Control overlay', async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(app.url)
  const paletteTrigger = page.getByRole('button', { name: 'Open command palette' })
  await paletteTrigger.click()
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  const search = palette.getByRole('combobox', { name: 'Search files and commands' })
  await search.fill('>toggle sidebar')
  await expect(
    palette.getByRole('option', { name: /Toggle Sidebar Show Source Control/ }),
  ).toBeVisible()
  await search.press('Enter')

  await expect(page.getByRole('complementary', { name: 'Source Control' })).toBeVisible()
  await expect(palette).toHaveCount(0)
  await page.keyboard.press('Control+k')
  await expect(palette).toBeVisible()
  await expect(search).toBeFocused()
  await search.fill('>toggle sidebar')
  await expect(search).toHaveValue('>toggle sidebar')
  await expect(
    palette.getByRole('option', { name: /Toggle Sidebar Hide Source Control/ }),
  ).toBeVisible()
})

test('global New File creates an in-memory untitled tab', async ({ page, app }) => {
  await page.goto(app.url)
  const paletteTrigger = page.getByRole('button', { name: 'Open command palette' })
  await paletteTrigger.click()
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  const search = palette.getByRole('combobox', { name: 'Search files and commands' })
  await search.fill('>new file')
  const newFile = palette.getByRole('option', {
    name: /New File Create an untitled file in memory/,
  })
  await expect(newFile).toBeVisible()
  await search.press('Enter')

  const tab = page.getByRole('tab', { name: 'Untitled-1' })
  await expect(tab).toBeVisible()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0)
  await expect(page.locator('[data-section="repository"]')).toBeVisible()

  const editor = page.locator('.code-view').locator('[contenteditable="true"], textarea').first()
  await expect(editor).toBeVisible()
  await editor.click()
  await expect(editor.locator('[data-editor-active-line]')).toBeAttached()
  const draftBackup = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().endsWith('/api/v1/drafts'),
  )
  await editor.pressSequentially('draft')
  await expect(tab.getByLabel('Unsaved changes')).toBeVisible()
  const backupRequest = await draftBackup
  const backupPayload = (await backupRequest.postDataJSON()) as {
    contents: string
    revision: number
  }
  expect(backupPayload.contents).toBe('draft')
  expect(backupPayload.revision).toBeGreaterThan(0)
  await page.keyboard.press('Control+z')
  await expect(tab.getByLabel('Unsaved changes')).toHaveCount(0)

  await editor.pressSequentially('saved')
  await expect(tab.getByLabel('Unsaved changes')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
  await editor.press('Control+s')
  const saveAs = page.getByRole('dialog', { name: 'Save As' })
  await expect(saveAs).toBeVisible()
  const savePath = saveAs.getByRole('textbox', { name: 'Repository-relative path' })
  await savePath.fill('saved.txt')
  await saveAs.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(saveAs).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'saved.txt' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(
    page.getByRole('tab', { name: 'saved.txt' }).getByLabel('Unsaved changes'),
  ).toHaveCount(0)
  await expect(page.getByLabel('Notifications')).toHaveCount(0)
  await expect(page.getByText(/could not remove its recovery backup/)).toHaveCount(0)

  await page.getByRole('button', { name: 'Open command palette' }).click()
  const secondPalette = page.getByRole('dialog', { name: 'Command palette' })
  const secondSearch = secondPalette.getByRole('combobox', { name: 'Search files and commands' })
  await secondSearch.fill('>new file')
  await secondSearch.press('Enter')
  const secondTab = page.getByRole('tab', { name: 'Untitled-2', includeHidden: true })
  await expect(secondTab).toBeVisible()
  const secondEditor = page
    .locator('.code-view')
    .locator('[contenteditable="true"], textarea')
    .first()
  await secondEditor.click()
  await expect(secondEditor.locator('[data-editor-active-line]')).toBeAttached()
  await secondEditor.pressSequentially('collision')
  await expect(secondTab.getByLabel('Unsaved changes')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
  await secondEditor.press('Control+s')
  const collisionSaveAs = page.getByRole('dialog', { name: 'Save As' })
  await collisionSaveAs.getByRole('textbox', { name: 'Repository-relative path' }).fill('saved.txt')
  await collisionSaveAs.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(
    page
      .getByLabel('Notifications')
      .getByRole('alert')
      .filter({ hasText: /already exists|exists|entry/i }),
  ).toBeVisible()
  await expect(collisionSaveAs).toBeVisible()
  expect(readFileSync(join(app.repo, 'saved.txt'), 'utf8')).toBe('saved')
  await expect(secondTab.getByLabel('Unsaved changes')).toBeVisible()
  await collisionSaveAs.getByRole('button', { name: 'Cancel', exact: true }).click()

  await page.getByRole('button', { name: 'Close untitled:' }).click()
  const dirtyClose = page.getByRole('dialog', { name: 'Save changes before closing?' })
  await expect(dirtyClose).toBeVisible()
  await expect(dirtyClose.getByRole('button', { name: 'Save', exact: true })).toBeVisible()
  await expect(dirtyClose.getByRole('button', { name: "Don't Save", exact: true })).toBeVisible()
  await dirtyClose.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dirtyClose).toHaveCount(0)
  await page.getByRole('button', { name: 'Close untitled:' }).click()
  const discardResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'DELETE' && response.url().includes('/api/v1/drafts'),
  )
  await page
    .getByRole('dialog', { name: 'Save changes before closing?' })
    .getByRole('button', { name: "Don't Save", exact: true })
    .click()
  const deletedDraft = await discardResponse
  expect(deletedDraft.status()).toBe(200)
  expect(new URL(deletedDraft.url()).searchParams.get('revision')).not.toBeNull()
  await expect(page.getByRole('tab', { name: 'Untitled-2' })).toHaveCount(0)
})

test('durable drafts recover after a backend restart on a new port', async ({ page, app }) => {
  await page.goto(app.url)
  await page.getByRole('button', { name: 'Open command palette' }).click()
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  const search = palette.getByRole('combobox', { name: 'Search files and commands' })
  await search.fill('>new file')
  await search.press('Enter')
  const editor = page.locator('.code-view').locator('[contenteditable="true"], textarea').first()
  await editor.click()
  const [backupResponse, backupPayload] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && response.url().endsWith('/api/v1/drafts'),
      { timeout: 10_000 },
    ),
    page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().endsWith('/api/v1/drafts'),
      { timeout: 10_000 },
    ),
    editor.pressSequentially('restart draft'),
  ])
  expect(
    backupResponse.status(),
    `${await backupResponse.text()} request=${backupPayload.postData()}`,
  ).toBe(200)

  const restarted = await app.restart()
  await page.goto(restarted.url)
  const recovery = page.getByRole('dialog', { name: 'Recover unsaved documents' })
  await expect(recovery).toBeVisible()
  await recovery.getByRole('button', { name: 'Restore copy' }).click()
  await expect(page.getByRole('tab', { name: 'Untitled-1 (Recovered)' })).toBeVisible()
  await expect(editor).toContainText('restart draft')
})

test('failed draft backup is visible without blocking local editing', async ({ page, app }) => {
  await page.route('**/api/v1/drafts', async (route) => {
    if (route.request().method() === 'POST') {
      await route.abort('failed')
      return
    }
    await route.continue()
  })
  await page.goto(app.url)
  await page.getByRole('button', { name: 'Open command palette' }).click()
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  const search = palette.getByRole('combobox', { name: 'Search files and commands' })
  await search.fill('>new file')
  await search.press('Enter')
  const editor = page.locator('.code-view').locator('[contenteditable="true"], textarea').first()
  await editor.click()
  await editor.pressSequentially('offline draft')
  await expect(
    page.locator('[role="alert"]').filter({ hasText: /Could not back up/ }),
  ).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Untitled-1' })).toBeVisible()
  await expect(
    page.getByRole('tab', { name: 'Untitled-1' }).getByLabel('Unsaved changes'),
  ).toBeVisible()
})

for (const fromHome of [false, true]) {
  test(
    fromHome
      ? 'closing fresh Home checks a recovered draft'
      : 'a recovered draft counts as unsaved without further edits',
    async ({ page, app }) => {
      await page.route('**/api/v1/drafts', async (route) => {
        if (route.request().method() !== 'GET') {
          await route.continue()
          return
        }
        await route.fulfill({
          json: [
            {
              schema: 1,
              documentId: 'recovery-document',
              clientId: 'recovery-client',
              folderKey: app.repo,
              label: 'Untitled-7',
              revision: 3,
              contents: 'recovered text',
              updatedAt: new Date().toISOString(),
            },
          ],
        })
      })
      const homeURL = new URL('../', app.url).href
      await page.goto(fromHome ? homeURL : app.url)
      const recovery = page.getByRole('dialog', { name: 'Recover unsaved documents' })
      await expect(recovery).toBeVisible()
      await expect(recovery).toContainText('Untitled-7')
      await recovery.getByRole('button', { name: 'Restore copy' }).click()
      await expect(recovery).toHaveCount(0)
      if (fromHome) {
        const close = page.getByRole('button', { name: `Back to ${basename(app.repo)}` })
        const dismiss = page.waitForEvent('dialog').then(async (dialog) => {
          await dialog.dismiss()
          expect(dialog.message()).toContain('unsaved file changes')
        })
        await Promise.all([dismiss, close.click()])
        await expect(page).toHaveURL(homeURL)
        await expect(close).toBeVisible()
        await Promise.all([
          page.waitForEvent('dialog').then((dialog) => dialog.accept()),
          close.click(),
        ])
        await expect(page).toHaveURL(app.url)
        return
      }
      const tab = page.getByRole('tab', { name: 'Untitled-7 (Recovered)' })
      await expect(tab).toBeVisible()
      const path = page.getByRole('combobox', { name: 'Folder path' })
      await path.fill(dirname(app.repo))
      await path.press('Enter')
      const discard = page.getByRole('alertdialog', {
        name: 'Discard unsaved changes and switch folder?',
      })
      await expect(discard).toContainText('1 unsaved file will be discarded.')
      await discard.getByRole('button', { name: 'Cancel' }).click()
      await expect(tab).toBeVisible()
      const unloadPrevented = await page.evaluate(() => {
        const event = new Event('beforeunload', { cancelable: true })
        return !window.dispatchEvent(event)
      })
      expect(unloadPrevented).toBe(true)
    },
  )
}

test('repository files can be edited, created in folders, and renamed', async ({ page, app }) => {
  const nextRepo = join(dirname(app.repo), 'repository-editor-switch-target')
  mkdirSync(nextRepo)
  runGit(nextRepo, 'init', '-q', '-b', 'trunk')
  runGit(nextRepo, 'config', 'user.email', 'e2e@example.com')
  runGit(nextRepo, 'config', 'user.name', 'Gitna E2E')
  writeFileSync(join(nextRepo, 'other.txt'), 'other repository\n')
  runGit(nextRepo, 'add', '--', 'other.txt')
  runGit(nextRepo, 'commit', '-qm', 'other repository')
  mkdirSync(join(app.repo, 'archive'))
  writeFileSync(join(app.repo, 'archive/keep.txt'), 'archive\n')

  await page.goto(app.url)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: (value: string) => {
          document.documentElement.dataset.copiedPath = value
          return Promise.resolve()
        },
      },
    })
  })
  await page.locator('[data-section="repository"]').click()

  const repositoryTree = page.locator('#gitna-repository-tree__tree')
  const mainTreeItem = repositoryTree.getByRole('treeitem', { name: 'main.txt', exact: true })
  await mainTreeItem.click({ button: 'right' })
  const copyRelativePath = page.getByRole('menuitem', { name: 'Copy Relative Path' })
  await expect(copyRelativePath).toBeVisible()
  await expect(page.getByRole('menu')).toHaveCSS('box-shadow', 'none')
  await copyRelativePath.click()
  await expect(page.locator('html')).toHaveAttribute('data-copied-path', 'main.txt')

  const featureTreeItem = repositoryTree.getByRole('treeitem', {
    name: 'feature.txt',
    exact: true,
  })
  await featureTreeItem.click()
  await expect(page.getByRole('tab', { name: 'feature.txt', exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'feature.txt', exact: true })).toContainText(
    'feature branch',
  )
  await expect(page.locator('span[data-connection-state]')).toHaveAttribute(
    'data-connection-state',
    'connected',
  )
  await featureTreeItem.dragTo(
    repositoryTree.getByRole('treeitem', { name: 'archive', exact: true }),
  )
  await expect.poll(() => existsSync(join(app.repo, 'archive/feature.txt'))).toBe(true)
  await expect.poll(() => existsSync(join(app.repo, 'feature.txt'))).toBe(false)
  await expect(page.getByRole('button', { name: 'Close archive/feature.txt' })).toBeVisible({
    timeout: 30_000,
  })
  // The tab updates before Explorer finishes replacing the old source row.
  await expect(repositoryTree.locator('[data-item-path="feature.txt"]')).toHaveCount(0)
  await expect(repositoryTree.locator('[data-item-path="archive/feature.txt"]')).toBeVisible()
  const mainEditor = page.getByRole('textbox', { name: 'main.txt' })
  await expect(async () => {
    await mainTreeItem.click()
    await expect(mainEditor).toBeVisible({ timeout: 1_000 })
  }).toPass()
  await expect(async () => {
    await mainEditor.click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type('\nedited in Gitna')
    await expect(page.getByRole('tab', { name: /main\.txt Unsaved changes/ })).toBeVisible({
      timeout: 1_000,
    })
  }).toPass()
  await page.getByRole('button', { name: 'Close main.txt' }).click()
  const discardDraft = page.getByRole('alertdialog', {
    name: 'Discard unsaved changes to main.txt?',
  })
  await expect(discardDraft).toBeVisible()
  await discardDraft.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('tab', { name: /main\.txt Unsaved changes/ })).toBeVisible()
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeEnabled()
  let releaseSave!: () => void
  let saveStarted!: () => void
  const started = new Promise<void>((resolve) => {
    saveStarted = resolve
  })
  let delayNextSave = true
  await page.route('**/api/v1/worktree/file', async (route) => {
    if (route.request().method() !== 'PUT' || !delayNextSave) {
      await route.continue()
      return
    }
    delayNextSave = false
    saveStarted()
    await new Promise<void>((resolve) => {
      releaseSave = resolve
    })
    await route.continue()
  })
  await save.click()
  await started
  const firstSaveResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().endsWith('/api/v1/worktree/file'),
  )
  await mainEditor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type(' while saving')
  releaseSave()
  const firstResponse = await firstSaveResponse
  expect(firstResponse.status(), await firstResponse.text()).toBe(200)
  await expect(page.getByRole('region', { name: 'Review' })).toBeVisible({
    timeout: 20_000,
  })
  await expect(save).toBeEnabled({ timeout: 20_000 })
  const secondSaveResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().endsWith('/api/v1/worktree/file'),
  )
  await save.click()
  const secondResponse = await secondSaveResponse
  expect(secondResponse.status(), await secondResponse.text()).toBe(200)
  await expect
    .poll(() => readFileSync(join(app.repo, 'main.txt'), 'utf8'))
    .toContain('edited in Gitna while saving')
  const savedStatus = page.getByRole('status').filter({ hasText: 'Saved' })
  await expect(savedStatus).toBeVisible()
  await expect(savedStatus).not.toBeVisible({ timeout: 3_000 })

  const repositoryActions = page.getByRole('button', { name: 'Explorer actions' })
  await repositoryActions.click()
  await page.getByRole('menuitem', { name: 'New Folder' }).click()
  let pathInput = page.getByRole('textbox', { name: 'Repository-relative path' })
  await pathInput.fill('notes')
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  await expect(page.getByRole('dialog', { name: 'New file' })).toBeVisible()
  pathInput = page.getByRole('textbox', { name: 'Repository-relative path' })
  await expect(pathInput).toHaveValue('notes/')
  await pathInput.fill('notes/new.txt')
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  const newEditor = page.getByRole('textbox', { name: 'notes/new.txt' })
  await expect(async () => {
    await newEditor.click()
    await page.keyboard.press('Control+a')
    await page.keyboard.type('new file from Gitna')
    await expect(page.getByRole('tab', { name: /new\.txt Unsaved changes/ })).toBeVisible({
      timeout: 1_000,
    })
  }).toPass()
  const newSave = page.getByRole('button', { name: 'Save', exact: true })
  await expect(page.getByRole('region', { name: 'Review' })).toBeVisible({
    timeout: 20_000,
  })
  await expect(newSave).toBeEnabled({ timeout: 20_000 })
  let saveRequests = 0
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().endsWith('/api/v1/worktree/file')) {
      saveRequests += 1
    }
  })
  let releaseSnapshot!: () => void
  const snapshotGate = new Promise<void>((resolve) => {
    releaseSnapshot = resolve
  })
  let snapshotStarted!: () => void
  const snapshotRequest = new Promise<void>((resolve) => {
    snapshotStarted = resolve
  })
  let failSnapshot = true
  const holdSnapshot = async (route: Route) => {
    if (failSnapshot) {
      failSnapshot = false
      await route.fulfill({ status: 500, json: { error: 'Refresh failed for test' } })
      return
    }
    snapshotStarted()
    await snapshotGate
    await route.continue()
  }
  await page.route('**/api/v1/snapshot', holdSnapshot)
  try {
    writeFileSync(join(app.repo, 'save-refresh-trigger.txt'), 'refresh before save\n')
    await snapshotRequest
    await expect(newSave).toBeDisabled()
    await newEditor.focus()
    await page.keyboard.press('Control+s')
    await expect(page.getByLabel('Notifications').getByRole('alert')).toContainText(
      'Refreshing backend state',
    )
    await expect(newEditor).toHaveText('new file from Gitna')
    await expect(page.getByRole('tab', { name: /new\.txt Unsaved changes/ })).toBeVisible()
    expect(readFileSync(join(app.repo, 'notes/new.txt'), 'utf8')).toBe('')
    expect(saveRequests).toBe(0)
  } finally {
    releaseSnapshot()
  }
  // Readiness can change between this assertion and the keyboard event. Retry
  // refused input, but stop as soon as the real file has the submitted draft.
  await expect(async () => {
    if (readFileSync(join(app.repo, 'notes/new.txt'), 'utf8') === 'new file from Gitna') return
    await expect(newSave).toBeEnabled({ timeout: 1_000 })
    await newEditor.focus()
    await page.keyboard.press('Control+s')
    await expect
      .poll(() => readFileSync(join(app.repo, 'notes/new.txt'), 'utf8'), { timeout: 1_000 })
      .toBe('new file from Gitna')
  }).toPass({ timeout: 10_000 })
  expect(saveRequests).toBe(1)
  await page.unroute('**/api/v1/snapshot', holdSnapshot)

  await page
    .locator('#gitna-repository-tree__tree')
    .getByRole('treeitem', { name: 'notes', exact: true })
    .dblclick()
  await page
    .locator('#gitna-repository-tree__tree')
    .getByRole('treeitem', { name: 'new.txt', exact: true })
    .click()
  await repositoryActions.click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  pathInput = page.getByRole('textbox', { name: 'Repository-relative path' })
  await pathInput.fill('notes/renamed.txt')
  await page.getByRole('button', { name: 'Rename', exact: true }).click()
  await expect.poll(() => existsSync(join(app.repo, 'notes/renamed.txt'))).toBe(true)
  await expect.poll(() => existsSync(join(app.repo, 'notes/new.txt'))).toBe(false)
  await expect(page.getByRole('tab', { name: 'renamed.txt', exact: true })).toBeVisible()

  const renamedEditor = page.getByRole('textbox', { name: 'notes/renamed.txt' })
  await expect(async () => {
    await renamedEditor.click()
    await page.keyboard.press('Control+End')
    await page.keyboard.insertText(' unsaved')
    await expect(page.getByRole('tab', { name: /renamed\.txt Unsaved changes/ })).toBeVisible({
      timeout: 1_000,
    })
  }).toPass()
  const unsavedContents = (await renamedEditor.textContent()) ?? ''
  expect(unsavedContents).toContain('unsaved')
  const repositoryPath = page.getByRole('combobox', { name: 'Folder path' })
  await repositoryPath.fill(join(app.repo, 'missing-repository'))
  await page.getByRole('button', { name: 'Switch folder' }).click()
  const switchConfirmation = page.getByRole('alertdialog', {
    name: 'Discard unsaved changes and switch folder?',
  })
  await expect(switchConfirmation).toBeVisible()
  await switchConfirmation.getByRole('button', { name: 'Discard and switch' }).click()
  await expect(page.getByRole('tab', { name: /renamed\.txt Unsaved changes/ })).toBeVisible()
  await expect(renamedEditor).toHaveText(unsavedContents)

  await repositoryPath.fill(nextRepo)
  await page.getByRole('button', { name: 'Switch folder' }).click()
  await expect(switchConfirmation).toBeVisible()
  await switchConfirmation.getByRole('button', { name: 'Discard and switch' }).click()
  await expect(repositoryPath).toHaveValue(nextRepo)
  await expect(page.getByRole('tab', { name: 'renamed.txt', exact: true })).toHaveCount(0)
})

test('dirty repository tabs survive external file removal', async ({ page, app }) => {
  writeFileSync(join(app.repo, 'external-draft.txt'), 'before external removal\n')
  await page.goto(app.url)
  await page.locator('[data-section="repository"]').click()
  const repositoryTree = page.locator('#gitna-repository-tree__tree')
  await repositoryTree.getByRole('treeitem', { name: 'external-draft.txt', exact: true }).click()
  const editor = page.getByRole('textbox', { name: 'external-draft.txt' })
  await editor.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('draft remains available')
  await expect(page.getByRole('tab', { name: /external-draft\.txt Unsaved changes/ })).toBeVisible()
  const mountedEditor = await editor.elementHandle()
  expect(mountedEditor).not.toBeNull()
  unlinkSync(join(app.repo, 'external-draft.txt'))
  await expect(
    repositoryTree.getByRole('treeitem', { name: 'external-draft.txt', exact: true }),
  ).toHaveCount(0)
  const draftTab = page.getByRole('tab', { name: /external-draft\.txt Unsaved changes/ })
  await expect(draftTab).toBeVisible()
  expect(await mountedEditor!.evaluate((element) => element.isConnected)).toBe(true)
  await repositoryTree.getByRole('treeitem', { name: 'main.txt', exact: true }).click()
  await draftTab.click()
  await expect(editor).toHaveText('draft remains available')
})

test('source control uses free pane space before scrolling', async ({ page, app }) => {
  runGit(app.repo, 'reset', '--hard', 'HEAD')
  runGit(app.repo, 'clean', '-fd')
  const paths = Array.from({ length: 13 }, (_, index) => `sidebar-${index + 1}.txt`)
  for (const path of paths) writeFileSync(join(app.repo, path), `initial ${path}\n`)
  runGit(app.repo, 'add', '--', ...paths)
  runGit(app.repo, 'commit', '-qm', 'add sidebar fixtures')
  for (const path of paths) writeFileSync(join(app.repo, path), `changed ${path}\n`)
  runGit(app.repo, 'add', '--', paths[0]!, paths[1]!)

  await page.goto(app.url)
  const sectionCount = (section: 'staged' | 'changes') =>
    page
      .locator(`[data-section="${section}"]`)
      .locator('xpath=ancestor::section[1]')
      .locator('.section-count')
  await expect(sectionCount('staged')).toHaveText('2')
  await expect(sectionCount('changes')).toHaveText('11')

  const workflow = page.locator('[data-pane-body="source-control"]')
  await expect(workflow).toHaveCSS('overflow-y', 'auto')
  await expect
    .poll(() => workflow.evaluate((element) => element.scrollHeight <= element.clientHeight + 1))
    .toBe(true)
  await expect(
    page
      .locator('#gitna-unstaged-tree__tree')
      .getByRole('treeitem', { name: 'sidebar-9.txt', exact: true }),
  ).toBeInViewport()

  await page.setViewportSize({ width: 1280, height: 420 })
  const changesScroll = page.locator(
    '#gitna-unstaged-tree__tree [data-file-tree-virtualized-scroll="true"]',
  )
  await expect
    .poll(() => changesScroll.evaluate((element) => element.scrollHeight > element.clientHeight))
    .toBe(true)
  await changesScroll.hover()
  await page.mouse.wheel(0, 600)
  await expect.poll(() => changesScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
})

test('ordinary folders open in Explorer and switch back to Git', async ({ page, app }) => {
  test.setTimeout(120_000)
  const folder = join(dirname(app.repo), 'ordinary-folder')
  mkdirSync(folder)
  mkdirSync(join(folder, 'empty'))
  mkdirSync(join(folder, 'nested'))
  mkdirSync(join(folder, 'drop-target'))
  mkdirSync(join(folder, '.pi-subagents', 'artifacts'), { recursive: true })
  mkdirSync(join(folder, '.worktrees', 'router-lifecycle'), { recursive: true })
  writeFileSync(join(folder, 'nested', 'child.txt'), 'nested child\n')
  writeFileSync(join(folder, 'drop-target', 'existing.txt'), 'existing\n')
  writeFileSync(join(folder, '.pi-subagents', 'artifacts', 'result.md'), 'result\n')
  writeFileSync(join(folder, '.worktrees', 'router-lifecycle', 'state.txt'), 'state\n')
  writeFileSync(join(folder, 'move-me.txt'), 'move me\n')
  writeFileSync(join(folder, 'large.bin'), Buffer.alloc(2_100_000))
  writeFileSync(join(folder, 'notes.txt'), 'folder note\n')
  writeFileSync(
    join(folder, 'preview.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  )

  await page.goto(app.url)
  await switchFolderWithKeyboard(page, app.repo, folder)
  const folderPath = page.getByRole('combobox', { name: 'Folder path' })

  await expect(folderPath).toHaveValue(folder)
  await expect(page.locator('[data-section="repository"]').locator('..')).toHaveCSS(
    'border-top-width',
    '0px',
  )
  await expect(page.getByText('Select a file from Explorer')).toBeVisible()
  await expect(page.getByPlaceholder('Commit message')).toHaveCount(0)
  await expect(page.locator('[data-section="graph"]')).toHaveCount(0)
  const explorer = page.locator('#gitna-repository-tree__tree')
  await expect(explorer.getByRole('treeitem')).toHaveCount(9)
  const empty = explorer.getByRole('treeitem', { name: 'empty', exact: true })
  await expect(empty).not.toHaveAttribute('aria-expanded')
  await expect(empty.locator('[data-item-section="icon"] svg')).toHaveCount(0)
  const worktrees = explorer.getByRole('treeitem', { name: '.worktrees', exact: true })
  await worktrees.click()
  await expect(worktrees).toHaveAttribute('aria-expanded', 'true')
  await expect(
    explorer.getByRole('treeitem', { name: 'router-lifecycle', exact: true }),
  ).toBeVisible()
  const subagents = explorer.getByRole('treeitem', { name: '.pi-subagents', exact: true })
  const subagentsBefore = await subagents.boundingBox()
  const explorerScroll = explorer.locator('[data-file-tree-virtualized-scroll="true"]')
  const scrollBefore = await explorerScroll.evaluate((element) => element.scrollTop)
  expect(subagentsBefore).not.toBeNull()
  await subagents.click()
  await expect(subagents).toHaveAttribute('aria-expanded', 'true')
  await expect(worktrees).toHaveAttribute('aria-expanded', 'true')
  await expect(explorer.getByRole('treeitem', { name: 'artifacts', exact: true })).toBeVisible()
  await expect
    .poll(() => explorerScroll.evaluate((element) => element.scrollTop))
    .toBe(scrollBefore)
  const subagentsAfter = await subagents.boundingBox()
  expect(subagentsAfter).not.toBeNull()
  expect(Math.abs(subagentsAfter!.y - subagentsBefore!.y)).toBeLessThanOrEqual(1)

  const refreshExplorer = page.getByRole('button', { name: 'Refresh Explorer' })
  const emptyChild = join(folder, 'empty', 'now-nonempty.txt')
  writeFileSync(emptyChild, 'now nonempty\n')
  await refreshExplorer.click()
  await expect(empty).toHaveAttribute('aria-expanded', 'false')
  await expect(empty.locator('[data-item-section="icon"] svg')).toHaveCount(1)
  await expect(worktrees).toHaveAttribute('aria-expanded', 'true')
  await expect(subagents).toHaveAttribute('aria-expanded', 'true')
  await expect
    .poll(() => explorerScroll.evaluate((element) => element.scrollTop))
    .toBe(scrollBefore)
  expect(Math.abs((await subagents.boundingBox())!.y - subagentsBefore!.y)).toBeLessThanOrEqual(1)

  unlinkSync(emptyChild)
  await refreshExplorer.click()
  await expect(empty).not.toHaveAttribute('aria-expanded')
  await expect(empty.locator('[data-item-section="icon"] svg')).toHaveCount(0)
  await expect(worktrees).toHaveAttribute('aria-expanded', 'true')
  await expect(subagents).toHaveAttribute('aria-expanded', 'true')
  await expect
    .poll(() => explorerScroll.evaluate((element) => element.scrollTop))
    .toBe(scrollBefore)
  expect(Math.abs((await subagents.boundingBox())!.y - subagentsBefore!.y)).toBeLessThanOrEqual(1)

  const nested = explorer.getByRole('treeitem', { name: 'nested', exact: true })
  await expect(nested).toHaveAttribute('aria-expanded', 'false')
  await nested.focus()
  await page.keyboard.press('ArrowRight')
  await expect(nested).toHaveAttribute('aria-expanded', 'true')
  await expect(explorer.getByRole('treeitem', { name: 'child.txt', exact: true })).toBeVisible()
  await expect(nested).toMatchAriaSnapshot('- treeitem "nested" [expanded]')
  // Observe intermediate states too: a final-state assertion misses a flashing chevron.
  const expansionChanges = await empty.evaluate(async (element) => {
    let changes = 0
    const observer = new MutationObserver((records) => {
      changes += records.length
    })
    observer.observe(element, { attributes: true, attributeFilter: ['aria-expanded'] })
    ;(element as HTMLElement).click()
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
    changes += observer.takeRecords().length
    observer.disconnect()
    return changes
  })
  expect(expansionChanges).toBe(0)
  await expect(empty).not.toHaveAttribute('aria-expanded')
  await expect(page.getByText('Select a file from Explorer')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)

  await explorer.getByRole('treeitem', { name: 'preview.png', exact: true }).click()
  await expect(page.getByRole('img', { name: 'preview.png', exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)

  const moveSource = explorer.getByRole('treeitem', { name: 'move-me.txt', exact: true })
  const dropTarget = explorer.getByRole('treeitem', { name: 'drop-target', exact: true })
  // Fixture writes can temporarily refuse a drag while the watcher refreshes.
  // Retry only the hover gesture; never dispatch a drop or move the file.
  await expect(async () => {
    await expect(page.locator('span[data-connection-state]')).toHaveAttribute(
      'data-connection-state',
      'connected',
    )
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer())
    try {
      const targetBox = await dropTarget.boundingBox()
      expect(targetBox).not.toBeNull()
      const dragPoint = {
        clientX: targetBox!.x + targetBox!.width / 2,
        clientY: targetBox!.y + targetBox!.height / 2,
        dataTransfer,
      }
      await moveSource.dispatchEvent('dragstart', { dataTransfer })
      await dropTarget.dispatchEvent('dragenter', dragPoint)
      await dropTarget.dispatchEvent('dragover', dragPoint)
      await expect(dropTarget).toHaveAttribute('aria-expanded', 'true', { timeout: 2_000 })
      await expect(
        explorer.getByRole('treeitem', { name: 'existing.txt', exact: true }),
      ).toBeVisible()
    } finally {
      await moveSource.dispatchEvent('dragend', { dataTransfer })
      await dataTransfer.dispose()
    }
  }).toPass({ timeout: 20_000 })
  expect(existsSync(join(folder, 'move-me.txt'))).toBe(true)
  const closeMoveSource = page.getByRole('button', { name: 'Close move-me.txt' })
  if ((await closeMoveSource.count()) > 0) await closeMoveSource.click()

  await explorer.getByRole('treeitem', { name: 'large.bin', exact: true }).click()
  const fileError = page.getByRole('alert')
  await expect(fileError).toContainText('Open large file?')
  await page.getByRole('button', { name: 'Open anyway', exact: true }).click()
  await expect(fileError).toContainText('Binary files can’t be opened in the editor.')
  expect(readFileSync(join(folder, 'large.bin'))).toEqual(Buffer.alloc(2_100_000))

  const fileRoute = '**/api/v1/worktree/file?*'
  await page.route(fileRoute, (route) =>
    route.fulfill({
      body: JSON.stringify({ error: 'read notes.txt: unexpected internal failure' }),
      contentType: 'application/json',
      status: 500,
    }),
  )
  await explorer.getByRole('treeitem', { name: 'notes.txt', exact: true }).click()
  await expect(fileError).toContainText(
    'Gitna couldn’t read this file. Try again or select another file.',
  )
  await expect(fileError).not.toContainText('unexpected internal failure')
  await page.unroute(fileRoute)

  await expect(explorer.getByRole('treeitem', { name: 'notes.txt', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Open command palette' }).click()
  const ordinaryPalette = page.getByRole('dialog', { name: 'Command palette' })
  await expect(ordinaryPalette.getByRole('button', { name: 'Include Ignored Files' })).toHaveCount(
    0,
  )
  await ordinaryPalette
    .getByRole('combobox', { name: 'Search files and commands' })
    .fill('child.txt')
  await ordinaryPalette.getByRole('option', { name: /child\.txt/ }).click()
  await expect(page.getByRole('textbox', { name: 'child.txt' })).toBeVisible()

  await page.getByRole('button', { name: 'Open command palette' }).click()
  await ordinaryPalette
    .getByRole('combobox', { name: 'Search files and commands' })
    .fill('notes.txt')
  await ordinaryPalette.getByRole('option', { name: /notes\.txt/ }).click()
  const editor = page.getByRole('textbox', { name: 'notes.txt' })
  await editor.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('updated folder note')
  await page.keyboard.press('Control+s')
  await expect
    .poll(() => readFileSync(join(folder, 'notes.txt'), 'utf8'))
    .toBe('updated folder note')

  await page.getByRole('button', { name: 'Close nested/child.txt' }).click()
  rmSync(join(folder, 'nested'), { recursive: true })
  await page.getByRole('button', { name: 'Refresh Explorer' }).click()
  await expect(nested).toHaveCount(0)
  await expect(explorer.getByRole('treeitem', { name: 'child.txt', exact: true })).toHaveCount(0)
  await expect(page.getByText(/directory no longer exists/i)).toHaveCount(0)
  await page.getByRole('button', { name: 'Open command palette' }).click()
  await ordinaryPalette
    .getByRole('combobox', { name: 'Search files and commands' })
    .fill('child.txt')
  await expect(ordinaryPalette.getByRole('option', { name: /child\.txt/ })).toHaveCount(0)
  await expect(ordinaryPalette.getByText('No files match.')).toBeVisible()
  await page.keyboard.press('Escape')

  await switchFolderWithKeyboard(page, folder, app.repo)
  await expect(page.getByPlaceholder('Commit message')).toBeVisible()
  await expect(page.locator('[data-section="graph"]')).toBeVisible()
})

test('compares two highlighted files from the Repository context menu', async ({ page, app }) => {
  test.setTimeout(120_000)
  const folder = join(dirname(app.repo), 'compare-folder')
  mkdirSync(folder)
  writeFileSync(join(folder, 'left.txt'), 'left baseline\n')
  writeFileSync(join(folder, 'right.txt'), 'right baseline\n')

  await page.goto(app.url)
  await switchFolderWithKeyboard(page, app.repo, folder)

  const explorer = page.locator('#gitna-repository-tree__tree')
  const left = explorer.getByRole('treeitem', { name: 'left.txt', exact: true })
  const right = explorer.getByRole('treeitem', { name: 'right.txt', exact: true })
  await left.click()
  const editor = page.getByRole('textbox', { name: 'left.txt' })
  await editor.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('dirty left')

  await right.click({ modifiers: ['Control'] })
  await expect(left).toHaveAttribute('aria-selected', 'true')
  await expect(right).toHaveAttribute('aria-selected', 'true')
  await right.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Compare Selected' }).click()

  await expect(page.getByRole('tab', { name: 'left.txt ↔ right.txt' })).toBeVisible()
  await expect(page.locator('.code-view')).toContainText('dirty left')
  await expect(page.getByText(/Unsaved: left\.txt \(Unsaved\)/)).toBeVisible()
  await page.getByRole('button', { name: 'Swap compared files' }).click()
  await expect(page.getByRole('tab', { name: 'right.txt ↔ left.txt' })).toBeVisible()
  await page.getByRole('button', { name: 'Close comparison of right.txt and left.txt' }).click()
  await expect(page.getByRole('tab', { name: /left\.txt Unsaved changes/ })).toBeVisible()
})

test('wide ordinary folders page near the Explorer end with an accessible fallback', async ({
  page,
  app,
}) => {
  test.setTimeout(120_000)
  const folder = join(dirname(app.repo), 'wide-ordinary-folder')
  mkdirSync(folder)
  for (let index = 0; index < 4_105; index += 1) {
    writeFileSync(join(folder, `file-${index.toString().padStart(4, '0')}.txt`), 'content\n')
  }

  await page.goto(app.url)
  await switchFolderWithKeyboard(page, app.repo, folder)

  const explorer = page.locator('#gitna-repository-tree__tree')
  const loadMore = page.getByRole('button', { name: 'Load more files in wide-ordinary-folder' })
  await expect(loadMore).toBeVisible()
  expect(await explorer.getByRole('treeitem').count()).toBeLessThan(100)
  await loadMore.click()
  await expect(loadMore).toBeEnabled()
  expect(await explorer.getByRole('treeitem').count()).toBeLessThan(100)
  const scroller = explorer.locator('[data-file-tree-virtualized-scroll="true"]')
  await scroller.hover()
  await expect(async () => {
    await page.mouse.wheel(0, 100_000)
    await expect(loadMore).toHaveCount(0, { timeout: 1_000 })
  }).toPass()
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight
    element.dispatchEvent(new Event('scroll'))
  })
  await expect(explorer.getByRole('treeitem', { name: 'file-4104.txt', exact: true })).toBeVisible()
  expect(await explorer.getByRole('treeitem').count()).toBeLessThan(100)
})

test('Gitna Home searches recent folders and protects dirty drafts', async ({ page, app }) => {
  test.setTimeout(120_000)
  const folder = join(dirname(app.repo), 'home-folder')
  const otherFolder = join(dirname(app.repo), 'search-parent-token', 'home-other-folder')
  mkdirSync(folder)
  mkdirSync(otherFolder, { recursive: true })
  writeFileSync(join(folder, 'notes.txt'), 'folder note\n')
  writeFileSync(join(otherFolder, 'other.txt'), 'other folder note\n')

  await page.goto(app.url)
  const capabilityUrl = new URL('../', page.url()).href
  await switchFolderWithKeyboard(page, app.repo, folder)
  await expect(page).toHaveTitle(`${basename(folder)} - Gitna`)
  await switchFolderWithKeyboard(page, folder, otherFolder)
  await expect(page).toHaveTitle(`${basename(otherFolder)} - Gitna`)
  await switchFolderWithKeyboard(page, otherFolder, app.repo)
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)

  const repositoryHeader = page.locator('[data-section="repository"]')
  if ((await repositoryHeader.getAttribute('aria-expanded')) === 'false') {
    await repositoryHeader.click()
  }
  await page
    .locator('#gitna-repository-tree__tree')
    .getByRole('treeitem', { name: 'main.txt', exact: true })
    .click()
  const editor = page.getByRole('textbox', { name: 'main.txt' })
  await editor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('dirty Home draft')

  await page.getByRole('button', { name: 'Open Gitna Home' }).click()
  await expect(page).toHaveURL(capabilityUrl)
  const homeTitle = page.getByRole('heading', { name: 'Welcome back to Gitna', exact: true })
  const homeLogo = page.getByRole('img', { name: 'Gitna' })
  const homeSurface = page.locator('main[aria-labelledby="gitna-home-title"]')
  const homeBack = page.getByRole('button', { name: `Back to ${basename(app.repo)}` })
  await expect(homeTitle).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0)
  await expect(homeTitle).toBeVisible()
  const [homeTitleBox, homeLogoBox] = await Promise.all([
    homeTitle.boundingBox(),
    homeLogo.boundingBox(),
  ])
  expect(homeTitleBox).not.toBeNull()
  expect(homeLogoBox).not.toBeNull()
  expect(
    Math.abs(homeTitleBox!.x + homeTitleBox!.width / 2 - (homeLogoBox!.x + homeLogoBox!.width / 2)),
  ).toBeLessThanOrEqual(1)
  expect(homeLogoBox!.y + homeLogoBox!.height).toBeLessThan(homeTitleBox!.y)
  expect(homeLogoBox!.width).toBeGreaterThanOrEqual(80)
  expect(homeLogoBox!.y).toBeLessThanOrEqual(128)
  const homeBackBox = await homeBack.boundingBox()
  expect(homeBackBox).not.toBeNull()
  expect(homeBackBox!.y + homeBackBox!.height).toBeLessThan(homeLogoBox!.y)
  await expect(homeSurface).toHaveCSS('overflow-y', 'auto')
  const visibleHomeLogo = homeLogo.locator('img:visible')
  await expect(visibleHomeLogo).toHaveAttribute('src', './gitna-logo-light.png')
  await expect
    .poll(() => visibleHomeLogo.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(64)
  if (process.env.GITNA_CAPTURE_REVIEW_FIXES) {
    await page.screenshot({ path: '/tmp/gitna-home-logo-desktop.png', fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: '/tmp/gitna-home-logo-mobile.png', fullPage: true })
    await page.setViewportSize({ width: 1280, height: 720 })
  }
  await expect(page.getByRole('textbox', { name: 'Folder path' })).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Switch folder' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Display settings' })).toHaveCount(0)
  const recentFolder = page.getByRole('button').filter({ hasText: basename(folder) })
  const recentOtherFolder = page.getByRole('button').filter({ hasText: basename(otherFolder) })
  await expect(recentFolder).toContainText(folder)
  await expect(recentOtherFolder).toContainText(otherFolder)
  const recentList = recentFolder.locator('xpath=ancestor::ul')
  await expect(recentList).toHaveCSS('overflow-y', 'visible')
  await expect(recentList).toHaveCSS('max-height', 'none')
  await expect(recentList).not.toHaveClass(/list-scrollbar/)
  const lastOpened = recentFolder.locator('time')
  await expect(lastOpened).toHaveText(/^(?:now|\d+ minutes? ago)$/)
  await expect(lastOpened).toHaveAttribute('title', /^Last opened /)
  await expect(lastOpened).toHaveAttribute('aria-label', /^Last opened /)
  const recentSearch = page.getByRole('searchbox', { name: 'Search recent folders' })
  await recentSearch.fill(basename(folder))
  await expect(recentFolder).toBeVisible()
  await expect(recentOtherFolder).toHaveCount(0)
  await recentSearch.fill('search-parent-token')
  await expect(recentFolder).toHaveCount(0)
  await expect(recentOtherFolder).toBeVisible()

  const openOtherInNewTab = page.getByRole('button', {
    name: `Open ${basename(otherFolder)} in new tab`,
  })
  const removeOtherFromRecent = page.getByRole('button', {
    name: `Remove ${basename(otherFolder)} from recent folders`,
  })
  await openOtherInNewTab.focus()
  await expect(openOtherInNewTab).toBeVisible()
  await removeOtherFromRecent.focus()
  await expect(removeOtherFromRecent).toBeVisible()
  await recentOtherFolder.hover()
  await expect(openOtherInNewTab.locator('svg')).toHaveCount(1)
  await expect(removeOtherFromRecent.locator('svg')).toHaveCount(1)
  await openOtherInNewTab.hover()
  const openTooltip = page.getByRole('tooltip', { name: 'Open in New Tab' })
  await expect(openTooltip).toBeVisible()
  expect(
    await openTooltip.evaluate((element) => {
      const shadow = getComputedStyle(element).boxShadow
      if (shadow === 'none') return true
      return [...shadow.matchAll(/rgba\([^)]*,\s*([\d.]+)\)/g)].every(
        (match) => Number(match[1]) === 0,
      )
    }),
  ).toBe(true)

  await page.route(
    '**/api/v1/folder',
    async (route) => {
      await route.fulfill({ status: 400, json: { error: 'test route failure' } })
    },
    { times: 1 },
  )
  const failedPopupPromise = page.waitForEvent('popup')
  await openOtherInNewTab.click()
  const failedPopup = await failedPopupPromise
  await expect(page.getByRole('alert')).toContainText('test route failure')
  await expect.poll(() => failedPopup.isClosed()).toBe(true)

  let releaseFolderOpen!: () => void
  const folderOpenGate = new Promise<void>((resolve) => {
    releaseFolderOpen = resolve
  })
  await page.route(
    '**/api/v1/folder',
    async (route) => {
      await folderOpenGate
      await route.continue()
    },
    { times: 1 },
  )
  const context = page.context()
  const workbench = '**/assets/workbench-*.js'
  const snapshot = '**/home-other-folder/api/v1/snapshot'
  let releaseWorkbench!: () => void
  let releaseSnapshot!: () => void
  const workbenchGate = new Promise<void>((resolve) => {
    releaseWorkbench = resolve
  })
  const snapshotGate = new Promise<void>((resolve) => {
    releaseSnapshot = resolve
  })
  await context.route(workbench, async (route) => {
    await workbenchGate
    await route.continue()
  })
  await context.route(snapshot, async (route) => {
    await snapshotGate
    await route.continue()
  })
  const popupPromise = page.waitForEvent('popup')
  await openOtherInNewTab.click()
  const otherPage = await popupPromise
  try {
    const opening = otherPage.getByRole('heading', {
      name: `Opening ${basename(otherFolder)}`,
      exact: true,
    })
    await otherPage.waitForTimeout(400)
    await expect(opening).toBeHidden()
    await expect(opening).toBeVisible()
    const loadingLogo = otherPage.locator('[data-folder-loading] img:visible')
    await expect(loadingLogo).toBeVisible()
    await expect
      .poll(() => loadingLogo.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBeGreaterThan(64)
    await expect(otherPage.getByRole('status')).toHaveText('Preparing your folder…')
    await expect(otherPage).toHaveTitle(`Opening ${basename(otherFolder)} - Gitna`)
    if (process.env.GITNA_CAPTURE_REVIEW_FIXES) {
      await otherPage.screenshot({ path: '/tmp/gitna-folder-loading-title.png', fullPage: true })
    }
    releaseFolderOpen()
    const startup = otherPage.locator('[data-startup-loading] .startup-content')
    await expect(startup).toHaveCSS('animation-delay', '0s')
    releaseWorkbench()
    await expect(otherPage.getByRole('heading', { name: 'Loading repository…' })).toBeVisible({
      timeout: 1000,
    })
  } finally {
    releaseFolderOpen()
    releaseWorkbench()
    releaseSnapshot()
    await context.unroute(workbench)
    await context.unroute(snapshot)
  }
  await expect(otherPage).toHaveTitle(`${basename(otherFolder)} - Gitna`)
  await expect(otherPage).toHaveURL(/\/home-other-folder\/$/)
  await expect(
    page.getByRole('heading', { name: 'Welcome back to Gitna', exact: true }),
  ).toBeVisible()
  await expect(page).toHaveURL(capabilityUrl)

  await page.route(
    '**/api/v1/folders/recent',
    async (route) => {
      await route.fulfill({ status: 500, json: { error: 'test removal failure' } })
    },
    { times: 1 },
  )
  await recentOtherFolder.hover()
  await removeOtherFromRecent.click()
  await expect(page.getByRole('alert')).toContainText('test removal failure')
  await expect(recentOtherFolder).toBeVisible()

  await recentOtherFolder.hover()
  await removeOtherFromRecent.click()
  await expect(recentOtherFolder).toHaveCount(0)
  await expect(recentSearch).toBeFocused()
  await otherPage.reload()
  await expect(otherPage).toHaveTitle(`${basename(otherFolder)} - Gitna`)

  await page.evaluate(async (path) => {
    const response = await fetch('api/v1/folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    })
    if (!response.ok) throw new Error(await response.text())
  }, otherFolder)
  await page.getByRole('button', { name: 'Refresh recent folders' }).click()
  await expect(recentOtherFolder).toBeVisible()
  await otherPage.close()

  const homeTrigger = page.getByRole('button', { name: 'Open Gitna Home' })
  await page.getByRole('button', { name: `Back to ${basename(app.repo)}` }).click()
  await expect(homeTrigger).toBeFocused()
  await expect(editor).toContainText('dirty Home draft')
  await homeTrigger.click()
  await recentSearch.fill(basename(folder))
  await recentSearch.press('ArrowDown')
  await expect(recentFolder).toBeFocused()
  await page.keyboard.press('Enter')
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('Discard unsaved changes and switch folder?')
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(
    page.getByRole('heading', { name: 'Welcome back to Gitna', exact: true }),
  ).toBeVisible()
  await recentFolder.click()
  await confirm.getByRole('button', { name: 'Discard and switch' }).click()

  await expect(
    page.getByRole('heading', { name: 'Welcome back to Gitna', exact: true }),
  ).toHaveCount(0)
  await expect(page).toHaveTitle(`${basename(folder)} - Gitna`)
  await expect(page.getByText('Select a file from Explorer')).toBeVisible()
  await expect(page.getByRole('tablist', { name: 'Open repository files' })).toHaveCount(0)

  await page.getByRole('button', { name: 'Open Gitna Home' }).click()
  const recentRepository = page.getByRole('button').filter({ hasText: basename(app.repo) })
  await expect(recentRepository).toContainText(app.repo)
  await recentRepository.click()
  await expect(
    page.getByRole('heading', { name: 'Welcome back to Gitna', exact: true }),
  ).toHaveCount(0)
  await expect(page).toHaveTitle(`${basename(app.repo)} - Gitna`)

  await page.getByRole('button', { name: 'Open Gitna Home' }).click()
  const openPath = page.getByPlaceholder('/path/to/folder')
  const missing = join(dirname(app.repo), 'missing-home-folder')
  await openPath.fill(missing)
  await page.getByRole('button', { name: 'Open Folder' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(openPath).toHaveValue(missing)
  await expect(
    page.getByRole('heading', { name: 'Welcome back to Gitna', exact: true }),
  ).toBeVisible()
  await expect(page).toHaveTitle('Gitna')
})

test('repository explorer shows and independently hides hidden and ignored files', async ({
  page,
  app,
}) => {
  const ignored = join(app.repo, 'ignored')
  mkdirSync(ignored)
  writeFileSync(join(app.repo, '.visible-hidden'), 'hidden\n')
  writeFileSync(join(app.repo, '.ignored-hidden'), 'ignored hidden\n')
  writeFileSync(join(ignored, 'generated.js'), 'generated\n')
  writeFileSync(join(app.repo, '.git', 'info', 'exclude'), '.ignored-hidden\nignored/\n')

  await page.goto(app.url)
  await page.locator('[data-section="repository"]').click()
  const repositoryTree = page.locator('#gitna-repository-tree__tree')
  const visibleHidden = repositoryTree.getByRole('treeitem', {
    name: '.visible-hidden',
    exact: true,
  })
  const ignoredFolder = repositoryTree.getByRole('treeitem', { name: 'ignored', exact: true })

  await expect(visibleHidden).toBeVisible()
  await expect(ignoredFolder).toBeVisible()

  await page.getByRole('button', { name: 'Explorer actions' }).click()
  const showHidden = page.getByRole('menuitemcheckbox', { name: 'Show hidden files' })
  const showIgnored = page.getByRole('menuitemcheckbox', { name: 'Show ignored files' })
  await expect(showHidden).toBeChecked()
  await expect(showIgnored).toBeChecked()

  await showHidden.click()
  await expect(showHidden).not.toBeChecked()
  await expect(showIgnored).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(visibleHidden).toHaveCount(0)
  await expect(ignoredFolder).toBeVisible()

  await page.getByRole('button', { name: 'Explorer actions' }).click()
  await showIgnored.click()
  await expect(showIgnored).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expect(ignoredFolder).toHaveCount(0)

  await page.getByRole('button', { name: 'Explorer actions' }).click()
  await showHidden.click()
  await showIgnored.click()
  await page.keyboard.press('Escape')
  await expect(visibleHidden).toBeVisible()
  await expect(ignoredFolder).toBeVisible()
})

test('branch picker, repository filters, list view, and graph stats use direct pane controls', async ({
  page,
  app,
}) => {
  const nested = join(app.repo, 'nested')
  mkdirSync(nested)
  writeFileSync(join(nested, 'clean.txt'), 'nested file\n')

  await page.goto(app.url)
  await page.locator('[data-section="repository"]').click()
  await expect(
    page
      .locator('#gitna-repository-tree__tree')
      .getByRole('treeitem', { name: 'nested', exact: true })
      .getByTitle('Contains git status items'),
  ).toBeVisible({ timeout: 30_000 })
  await page.locator('[data-section="graph"]').click()
  await expect(page.locator('[data-section="repository"] .section-count')).toHaveAttribute(
    'title',
    /files in Repository/,
  )
  await expect(page.locator('[data-section="graph"] .section-count')).toHaveAttribute(
    'title',
    /commits in Graph/,
  )
  const sourceControlActions = [
    page.getByRole('button', { name: /^Switch branch · main$/ }),
    page.getByRole('button', { name: 'Fetch' }),
    page.getByRole('button', { name: 'More actions', exact: true }),
  ]
  const actionBoxes = await Promise.all(sourceControlActions.map((action) => action.boundingBox()))
  for (let index = 1; index < actionBoxes.length; index += 1) {
    const previous = actionBoxes[index - 1]
    const current = actionBoxes[index]
    expect(previous).not.toBeNull()
    expect(current).not.toBeNull()
    expect(current!.x).toBeGreaterThanOrEqual(previous!.x + previous!.width)
    expect(current!.width).toBeGreaterThan(0)
  }
  await sourceControlActions[0].click()
  const branchInput = page.getByRole('textbox', { name: 'Search or create branch' })
  await branchInput.fill('topic')
  await page.getByRole('button', { name: 'New' }).click()
  await expect(page.locator('[data-section="workflow"] .section-title')).toHaveText('topic')
  await expect(page.locator('button[aria-label="Publish branch"]')).toBeVisible()

  const repositoryFilter = page.getByRole('button', { name: 'Filter by Git status' })
  await expect(repositoryFilter).toHaveAttribute('aria-pressed', 'false')
  await repositoryFilter.click()
  await expect(page.getByText('Filter by Git status')).toBeVisible()
  await expect(page.getByText('Alt-click to show only one status')).toBeVisible()
  const statusFilters = Object.fromEntries(
    ['Modified', 'Untracked', 'Renamed', 'Deleted'].map((status) => [
      status,
      page.getByRole('menuitemcheckbox', { name: status }),
    ]),
  )
  for (const status of Object.values(statusFilters)) await expect(status).toBeVisible()
  const clearFilter = page.getByRole('menuitem', { name: 'Clear filter' })
  await expect(clearFilter).toBeDisabled()
  await statusFilters.Modified.click()
  await statusFilters.Untracked.click()
  await expect(statusFilters.Modified).toBeChecked()
  await expect(statusFilters.Untracked).toBeChecked()
  await statusFilters.Deleted.click({ modifiers: ['Alt'] })
  await expect(statusFilters.Deleted).toBeChecked()
  await expect(statusFilters.Modified).not.toBeChecked()
  await expect(statusFilters.Untracked).not.toBeChecked()
  await expect(page.locator('[data-section="repository"] .section-count')).toContainText('/')
  await page.keyboard.press('Escape')
  const repositoryTree = page.locator('#gitna-repository-tree__tree')
  await expect(
    repositoryTree.getByRole('treeitem', { name: 'delete.txt', exact: true }),
  ).toBeVisible()
  await expect(repositoryTree.getByRole('treeitem', { name: 'main.txt', exact: true })).toHaveCount(
    0,
  )

  await repositoryFilter.click()
  await statusFilters.Untracked.click({ modifiers: ['Alt'] })
  await page.keyboard.press('Escape')
  await expect(
    repositoryTree.getByRole('treeitem', { name: 'clean.txt', exact: true }),
  ).toBeVisible()

  await repositoryFilter.click()
  await clearFilter.click()
  await expect(repositoryFilter).toHaveAttribute('aria-pressed', 'false')

  await page.getByRole('button', { name: 'Explorer actions' }).click()
  await page.getByRole('menuitem', { name: 'Collapse all folders' }).click()
  await expect(
    page.locator('#gitna-repository-tree__tree').getByRole('treeitem', {
      name: 'clean.txt',
      exact: true,
    }),
  ).toHaveCount(0)
  await page.getByRole('button', { name: 'Explorer actions' }).click()
  await page.getByRole('menuitem', { name: 'Expand all folders' }).click()

  await page.getByRole('button', { name: 'Explorer actions' }).click()
  await page.getByRole('menuitem', { name: /Show as List/ }).click()
  await expect(
    page.locator('#gitna-repository-tree__tree').getByRole('treeitem', {
      name: 'nested › clean.txt',
      exact: true,
    }),
  ).toBeVisible()

  await page.getByRole('button', { name: 'Graph actions' }).click()
  await expect(page.getByRole('menuitem', { name: 'Show as Tree' })).toHaveAttribute(
    'data-selected',
    'true',
  )
  await page.getByRole('menuitem', { name: 'Show as List' }).click()
  await page.getByRole('button', { name: 'Graph actions' }).click()
  await expect(page.getByRole('menuitem', { name: 'Show as List' })).toHaveAttribute(
    'data-selected',
    'true',
  )
  await expect(page.getByRole('menuitem', { name: 'Reload history' })).toHaveCount(0)
  await page.keyboard.press('Escape')

  const mergeCommit = page.getByRole('button', { name: /^merge feature/ }).first()
  await mergeCommit.hover()
  const tooltip = page.getByRole('tooltip')
  await expect(tooltip).toContainText(/\d+ files?/)
  await expect(tooltip).toContainText(/\+\d+/)
  await expect(tooltip).toContainText(/−\d+/)
})

test('repository tree keeps a bounded virtualized viewport for thousands of files', async ({
  page,
  app,
}) => {
  test.setTimeout(120_000)
  const directory = join(app.repo, 'virtualized-files')
  mkdirSync(directory)
  for (let index = 0; index < 2_500; index++) {
    writeFileSync(join(directory, `file-${index.toString().padStart(4, '0')}.txt`), 'content\n')
  }

  await page.goto(app.url)
  const repositoryHeader = page.locator('[data-section="repository"]')
  await repositoryHeader.click()
  await expect
    .poll(
      async () => {
        const count = await repositoryHeader.locator('.section-count').textContent()
        return Number.parseInt(count?.replace(/\D/g, '') ?? '0', 10)
      },
      { timeout: 30_000 },
    )
    .toBeGreaterThan(2_000)

  const changesTree = page.locator('#gitna-unstaged-tree__tree')
  const changesVirtualScroll = changesTree.locator('[data-file-tree-virtualized-scroll="true"]')
  await expect(changesVirtualScroll).toBeVisible()
  await expect
    .poll(() =>
      changesVirtualScroll.evaluate((element) => element.scrollHeight / element.clientHeight),
    )
    .toBeGreaterThan(10)
  await expect.poll(() => changesTree.getByRole('treeitem').count()).toBeLessThan(200)
  const stagedSection = page
    .locator('[data-section="staged"]')
    .locator('xpath=ancestor::section[1]')
  const stagedBox = await stagedSection.boundingBox()
  expect(stagedBox).not.toBeNull()
  expect(stagedBox!.height).toBeLessThan(160)

  const repositoryBody = page.locator('[data-pane-body="repository"]')
  const repositoryTree = page.locator('#gitna-repository-tree__tree')
  const repositoryVirtualScroll = repositoryTree.locator(
    '[data-file-tree-virtualized-scroll="true"]',
  )
  await expect(repositoryBody).toHaveCSS('overflow-y', 'hidden')
  await expect(repositoryVirtualScroll).toBeVisible()
  const virtualizedFolder = repositoryTree.getByRole('treeitem', {
    name: 'virtualized-files',
    exact: true,
  })
  await virtualizedFolder.click()
  await expect(virtualizedFolder).toHaveAttribute('aria-expanded', 'true')
  await expect
    .poll(() =>
      repositoryVirtualScroll.evaluate((element) => element.scrollHeight / element.clientHeight),
    )
    .toBeGreaterThan(10)
  await expect.poll(() => repositoryTree.getByRole('treeitem').count()).toBeLessThan(200)

  await page.locator('[data-section="staged"]').click()
  await page.locator('[data-section="changes"]').click()
  await expect
    .poll(
      async () => (await page.locator('[data-pane="source-control"]').boundingBox())?.height ?? 0,
    )
    .toBeLessThan(300)
})

test('embedded binary serves the branded React frontend', async ({ page, app }) => {
  const response = await page.goto(app.url)
  expect(response?.status()).toBe(200)
  await expect(page.getByRole('img', { name: 'Gitna' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Collapse all files' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Theme settings' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Display settings' })).toBeVisible()
  await expect(page.locator('diffs-container').first()).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('button', { name: 'Stage file modified.txt' })).toHaveCSS(
    'cursor',
    'pointer',
  )
  await expect(page.locator('aside[aria-label="Source Control"]')).toBeVisible()
  await expect(page.locator('[data-section="repository"]')).toBeVisible()
  await expect(page.locator('[data-section="workflow"]')).toBeVisible()
  await expect(page.locator('[data-section="graph"]')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Files', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Comments', exact: true })).toHaveCount(0)

  await page.getByRole('button', { name: 'Display settings' }).click()
  await expect(page.getByRole('menu')).toHaveCSS('box-shadow', 'none')
  await expect(page.getByText('Backgrounds', { exact: true })).toBeVisible()
  await expect(page.getByText('Line numbers', { exact: true })).toBeVisible()
  await expect(page.getByText('Local browser-based Git workbench', { exact: true })).toHaveCount(0)
  const appVersion = await page.evaluate(async () => {
    const response = await fetch('api/v1/snapshot')
    if (!response.ok) throw new Error(`snapshot request failed: ${response.status}`)
    return ((await response.json()) as { appVersion: string }).appVersion
  })
  await expect(page.locator('[data-gitna-version]')).toHaveText(
    appVersion === 'dev' ? 'dev' : `v${appVersion}`,
  )
  await expect(page.getByRole('link', { name: 'GitHub repository' })).toHaveAttribute(
    'href',
    'https://github.com/roie/gitna',
  )
  const npmPackageLink = page.getByRole('link', { name: 'npm package' })
  await expect(npmPackageLink).toHaveAttribute('href', 'https://www.npmjs.com/package/gitna')
  await expect(npmPackageLink.locator('svg path')).toHaveCount(1)
  await expect(npmPackageLink.locator('svg path')).toHaveAttribute('fill', 'currentColor')
  await page.keyboard.press('Escape')
})

test('bounded review contract serves all scopes from the real repository', async ({
  request,
  app,
}) => {
  const [unstaged, staged, commit, compare] = await Promise.all([
    readReview(request, new URL('api/v1/review?scope=unstaged', app.url).href),
    readReview(request, new URL('api/v1/review?scope=staged', app.url).href),
    readReview(request, new URL(`api/v1/review?scope=commit&commit=${app.headOid}`, app.url).href),
    readReview(
      request,
      new URL(`api/v1/review?scope=compare&from=${app.baseOid}&to=${app.headOid}`, app.url).href,
    ),
  ])

  expect(unstaged.identity.scope).toBe('unstaged')
  expect(unstaged.supplements).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'modified.txt' }),
      expect.objectContaining({ path: 'two-hunk.txt' }),
      expect.objectContaining({ path: 'untracked.txt', kind: 'untracked' }),
      expect.objectContaining({
        path: 'large-untracked.txt',
        diff: expect.objectContaining({ tooLarge: true }),
      }),
    ]),
  )

  expect(staged.identity.scope).toBe('staged')
  expect(staged.supplements).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'staged.txt' }),
      expect.objectContaining({ path: 'rename-new.txt', kind: 'renamed' }),
      expect.objectContaining({ path: 'delete.txt', kind: 'deleted' }),
    ]),
  )

  expect(commit.identity.commit).toBe(app.headOid)
  expect(commit.supplements).toEqual(
    expect.arrayContaining([expect.objectContaining({ path: 'feature.txt' })]),
  )

  expect(compare.identity.from).toBe(app.baseOid)
  expect(compare.identity.to).toBe(app.headOid)
  expect(compare.supplements).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'main.txt' }),
      expect.objectContaining({ path: 'feature.txt' }),
    ]),
  )
  for (const review of [unstaged, staged, commit, compare]) {
    expect(review.generation).toBeGreaterThan(0)
  }
})

test('repository filter hides once its statuses are gone and header icons toggle panes', async ({
  page,
  app,
}) => {
  await page.goto(app.url)
  const repositoryHeader = page.locator('[data-section="repository"]')
  await repositoryHeader.locator('svg').first().click()
  await expect(repositoryHeader).toHaveAttribute('aria-expanded', 'true')
  const repositoryFilter = page.getByRole('button', { name: 'Filter by Git status' })
  await repositoryFilter.click()
  await page.getByRole('menuitemcheckbox', { name: 'Untracked' }).click()
  await page.keyboard.press('Escape')
  await expect(repositoryFilter).toHaveAttribute('aria-pressed', 'true')

  runGit(app.repo, 'clean', '-fdq')
  await expect(repositoryFilter).toHaveAttribute('aria-pressed', 'false')

  runGit(app.repo, 'reset', '-q', '--hard')
  await expect(repositoryFilter).toHaveCount(0)
  await repositoryHeader.locator('svg').first().click()
  await expect(repositoryHeader).toHaveAttribute('aria-expanded', 'false')
})

test('a file created while the repository tree is open appears in sorted position', async ({
  page,
  app,
}) => {
  await page.goto(app.url)
  await page.locator('[data-section="repository"]').click()
  const tree = page.locator('#gitna-repository-tree__tree')
  const row = (name: string) => tree.getByRole('treeitem', { name, exact: true })
  await expect(row('main.txt')).toBeVisible()
  writeFileSync(join(app.repo, 'b-new.txt'), 'new\n')
  await expect(row('b-new.txt')).toBeVisible()
  const top = async (name: string) => (await row(name).boundingBox())!.y
  expect(await top('b-new.txt')).toBeLessThan(await top('main.txt'))
})
