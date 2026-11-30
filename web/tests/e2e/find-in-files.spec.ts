import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, expect } from './fixtures.js'

test('optional search tools are downloaded only when first opened', async ({ page, app }) => {
  const downloadedTools = new Set<string>()
  page.on('request', (request) => {
    const match = new URL(request.url()).pathname.match(
      /\/(command-palette|find-in-files)-[^/]+\.js$/,
    )
    if (match)
      downloadedTools.add(match[1] === 'command-palette' ? 'CommandPalette' : 'FindInFiles')
  })

  await page.goto(app.url)
  const paletteTrigger = page.getByRole('button', { name: 'Open command palette' })
  await expect(paletteTrigger).toBeVisible()
  expect([...downloadedTools]).toEqual([])

  await paletteTrigger.click()
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible()
  expect([...downloadedTools]).toEqual(['CommandPalette'])

  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+Shift+f')
  await expect(
    page.getByRole('region', { name: 'Find in Files' }).getByRole('textbox', {
      name: 'Search files',
      exact: true,
    }),
  ).toBeFocused()
  expect([...downloadedTools]).toEqual(['CommandPalette', 'FindInFiles'])
})

test('Find in Files keeps its query, focuses on shortcut, and opens matching lines', async ({
  page,
  app: gitna,
}) => {
  await page.goto(gitna.url)
  await expect(page.getByRole('button', { name: 'Open command palette' })).toBeVisible()
  await page.keyboard.press('Control+Shift+f')
  const search = page.getByRole('region', { name: 'Find in Files' })
  const input = search.getByRole('textbox', { name: 'Search files', exact: true })
  await expect(input).toBeFocused()
  await input.fill('FIFTY')
  await expect(search.getByText('1 result in 1 file', { exact: true })).toBeVisible()
  await search.getByRole('button', { name: 'Open two-hunk.txt:50' }).click()
  await expect(page.getByRole('tab', { name: /two-hunk.txt/ })).toBeVisible()
  const editor = page.locator('.code-view').locator('[contenteditable="true"], textarea').first()
  await expect(editor).toBeFocused()
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(CSS.highlights.get('gitna-search') ?? [], (range) =>
          range instanceof Range ? range.toString() : null,
        ),
      ),
    )
    .toEqual(['FIFTY'])
  await page.keyboard.insertText('HERE:')
  await expect(editor.getByText('HERE:FIFTY', { exact: true })).toBeVisible()
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+Shift+f')
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('FIFTY')
  await search.getByRole('button', { name: 'Show Source Control' }).click()
  await page.getByRole('button', { name: 'Explorer actions', exact: true }).click()
  await page.getByRole('menuitem', { name: /^Find in Files/ }).click()
  await expect(input).toHaveValue('FIFTY')
  await expect(input).toBeFocused()
  await expect(search.getByText('1 result in 1 file', { exact: true })).toBeVisible()
  await page.screenshot({ path: join(tmpdir(), 'gitna-find-desktop.png') })
  await input.press('ArrowDown')
  await page.keyboard.press('ArrowLeft')
  await expect(search.getByRole('button', { name: 'Open two-hunk.txt:50' })).toHaveCount(0)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  await expect(search.getByRole('button', { name: 'Open two-hunk.txt:50' })).toBeFocused()
  await search.getByRole('button', { name: 'Clear search' }).click()
  await expect(input).toHaveValue('')
  await expect(search.getByText('No results found.')).toHaveCount(0)
})

test('Find in Files keeps a query typed before the first read and clears it on folder switch', async ({
  page,
  app: gitna,
}) => {
  const destination = join(dirname(gitna.repo), 'other')
  mkdirSync(destination)
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/v1/snapshot', async (route) => {
    await released
    await route.continue().catch(() => undefined)
  })
  const search = page.getByRole('region', { name: 'Find in Files' })
  const input = search.getByRole('textbox', { name: 'Search files', exact: true })
  try {
    await page.goto(gitna.url)
    await expect(page.getByRole('button', { name: 'Open command palette' })).toBeVisible()
    await page.keyboard.press('Control+Shift+f')
    await input.fill('FIFTY')
    const snapshot = page.waitForResponse('**/api/v1/snapshot')
    release()
    await snapshot
    await expect(page).toHaveTitle(`${basename(gitna.repo)} - Gitna`)
    await expect(search.getByText('1 result in 1 file', { exact: true })).toBeVisible()
    await expect(input).toHaveValue('FIFTY')
  } finally {
    release()
  }
  await page.unroute('**/api/v1/snapshot')
  const folder = page.getByRole('combobox', { name: 'Folder path' })
  await folder.fill(destination)
  await folder.press('Enter')
  await expect(page).toHaveTitle(`${basename(destination)} - Gitna`)
  await page.keyboard.press('Control+Shift+f')
  await expect(input).toHaveValue('')
})

test('Find in Files centers the clicked match in the editor', async ({ page, app }) => {
  const query = 'unique_position_probe'
  const lines = Array.from({ length: 240 }, (_, i) =>
    i === 119 ? query : `ordinary line ${i + 1}`,
  )
  writeFileSync(join(app.repo, 'position.txt'), `${lines.join('\n')}\n`)

  await page.goto(app.url)
  await expect(page.getByRole('button', { name: 'Open command palette' })).toBeVisible()
  await page.keyboard.press('Control+Shift+f')
  await page.getByRole('textbox', { name: 'Search files', exact: true }).fill(query)
  const hit = page.getByRole('button', { name: 'Open position.txt:120', exact: true })
  const row = page.locator('diffs-container [data-line="120"]').filter({ hasText: query })
  const distanceFromCenter = () =>
    row.evaluate((element) => {
      const view = (element.getRootNode() as ShadowRoot).host.closest('.code-view')!
      const viewport = view.getBoundingClientRect()
      const line = element.getBoundingClientRect()
      return Math.abs((line.top + line.height / 2 - viewport.top) / viewport.height - 0.5)
    })

  await hit.click()
  await expect.poll(distanceFromCenter).toBeLessThan(0.1)
  await page.keyboard.press('Control+Home')
  await expect(row).not.toBeInViewport()
  await hit.click()
  await expect.poll(distanceFromCenter).toBeLessThan(0.1)
})

test('Source Control preserves its commit draft across search and a failed commit', async ({
  page,
  app,
}) => {
  await page.goto(app.url)
  const composer = page.getByRole('textbox', { name: 'Commit message' })
  const amend = page.getByRole('switch', { name: 'Amend' })
  await composer.fill('Keep this commit draft while searching')
  await amend.click()
  await page.keyboard.press('Control+Shift+f')
  const search = page.getByRole('region', { name: 'Find in Files' })
  await search.getByRole('textbox', { name: 'Search files', exact: true }).fill('FIFTY')
  await expect(search.getByText('1 result in 1 file', { exact: true })).toBeVisible()
  await search.getByRole('button', { name: 'Show Source Control' }).click()
  await expect(composer).toHaveValue('Keep this commit draft while searching')
  await expect(amend).toBeChecked()

  const commitRoute = '**/api/v1/operations?op=commit'
  await page.route(commitRoute, (route) =>
    route.fulfill({ status: 200, json: { ok: false, stderr: 'Commit rejected for test' } }),
  )
  const commit = page.getByRole('button', { name: 'Commit', exact: true })
  await commit.click()
  await expect(page.getByText('Commit rejected for test', { exact: true }).first()).toBeVisible()
  await expect(composer).toHaveValue('Keep this commit draft while searching')
  await expect(amend).toBeChecked()

  await page.unroute(commitRoute)
  await commit.click()
  await expect(composer).toHaveValue('')
})

test('Find in Files filters, regex highlights and ignore controls use the real backend', async ({
  page,
  app: gitna,
}) => {
  mkdirSync(join(gitna.repo, 'nested'), { recursive: true })
  writeFileSync(
    join(gitna.repo, 'nested/search.txt'),
    '😀 NeedLE needle needles\n' + 'x'.repeat(600) + ' needle\n',
  )
  writeFileSync(join(gitna.repo, '.gitignore'), 'ignored/\n')
  mkdirSync(join(gitna.repo, 'ignored'), { recursive: true })
  writeFileSync(join(gitna.repo, 'ignored/search.txt'), 'needle\n')
  await page.goto(gitna.url)
  await expect(page.getByRole('button', { name: 'Open command palette' })).toBeVisible()
  await page.keyboard.press('Control+Shift+f')
  const search = page.getByRole('region', { name: 'Find in Files' })
  await search.getByRole('textbox', { name: 'Search files', exact: true }).fill('need[a-z]+')
  await search.getByRole('button', { name: 'Use regular expression', exact: true }).click()
  await expect(search.getByText('4 results in 1 file', { exact: true })).toBeVisible()
  await expect(search.locator('mark')).toHaveCount(4)
  await search.getByRole('button', { name: 'Filters', exact: true }).click()
  await search.getByLabel('Use ignore files').uncheck()
  await expect(search.getByText('5 results in 2 files', { exact: true })).toBeVisible()
  await search.getByRole('textbox', { name: 'Files to exclude' }).fill('**/ignored/**')
  await expect(search.getByText('4 results in 1 file', { exact: true })).toBeVisible()
  await search.getByRole('textbox', { name: 'Files to include' }).fill('**/*.txt')
  await expect(search.getByText('4 results in 1 file', { exact: true })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.keyboard.press('Control+Shift+f')
  await expect(search.getByRole('textbox', { name: 'Search files', exact: true })).toBeFocused()
  await page.screenshot({ path: join(tmpdir(), 'gitna-find-mobile.png') })
  await search
    .getByRole('button', { name: 'Open nested/search.txt:1', exact: true })
    .first()
    .click()
  const editor = page.locator('.code-view').locator('[contenteditable="true"], textarea').first()
  await expect(editor).toBeFocused()
  await page.keyboard.insertText('HIT:')
  await expect(editor.getByText('😀 HIT:NeedLE needle needles', { exact: true })).toBeVisible()
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+Shift+f')
  await search.getByRole('textbox', { name: 'Search files', exact: true }).fill('[')
  await expect(search.getByRole('alert')).toBeVisible()
  await search
    .getByRole('textbox', { name: 'Search files', exact: true })
    .fill('not-found-anywhere')
  await expect(search.getByText('No results found.')).toBeVisible()
})

test('search uses file-type icons and highlights every editor match without changing selection', async ({
  page,
  app,
}) => {
  writeFileSync(join(app.repo, 'matches.ts'), 'export const needle = "needle"\n// needle again\n')
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto(app.url)
  await expect(page.getByRole('button', { name: 'Open command palette' })).toBeVisible()
  await page.keyboard.press('Control+Shift+f')
  const search = page.getByRole('region', { name: 'Find in Files' })
  const input = search.getByRole('textbox', { name: 'Search files', exact: true })
  await input.fill('needle')
  await expect(search.getByText('3 results in 1 file', { exact: true })).toBeVisible()
  await expect(search.locator('[data-icon-token="typescript"]')).toBeVisible()
  await search.getByRole('button', { name: 'Open matches.ts:1', exact: true }).first().click()
  await expect(page.getByRole('textbox', { name: 'matches.ts', exact: true })).toBeFocused()
  const highlightedText = () =>
    page.evaluate(() =>
      Array.from(CSS.highlights.get('gitna-search') ?? [], (range) =>
        range instanceof Range ? range.toString() : null,
      ),
    )
  await expect.poll(highlightedText).toEqual(['needle', 'needle', 'needle'])
  await expect
    .poll(() => page.evaluate(() => CSS.highlights.get('gitna-search-active')?.size))
    .toBe(1)
  await page.keyboard.press('Control+Shift+f')
  await expect(input).toBeFocused()
  await expect.poll(highlightedText).toEqual(['needle', 'needle', 'needle'])
  const expectPierreHighlightColors = async () => {
    const colors = await page
      .locator('diffs-container [data-line]')
      .first()
      .evaluate((row) =>
        ['gitna-search', 'gitna-search-active', 'diffs-search-match', 'diffs-search-current'].map(
          (name) => {
            const style = getComputedStyle(row, `::highlight(${name})`)
            return { background: style.backgroundColor, foreground: style.color }
          },
        ),
      )
    const [match, current, pierreMatch, pierreCurrent] = colors
    expect(pierreMatch.background).not.toBe(pierreCurrent.background)
    expect(match).toEqual(pierreMatch)
    expect(current).toEqual(pierreCurrent)
  }
  await expectPierreHighlightColors()
  await page.screenshot({ path: join(tmpdir(), 'gitna-search-highlights-light.png') })
  await page.getByRole('button', { name: 'Theme settings' }).click()
  await page.getByRole('menu').getByRole('button', { name: 'Dark', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect.poll(highlightedText).toEqual(['needle', 'needle', 'needle'])
  await expectPierreHighlightColors()
  await page.screenshot({ path: join(tmpdir(), 'gitna-search-highlights-dark.png') })
  await input.fill('again')
  await expect(search.getByText('1 result in 1 file', { exact: true })).toBeVisible()
  await expect.poll(highlightedText).toEqual(['again'])
  await search.getByRole('button', { name: 'Clear search' }).click()
  await expect.poll(highlightedText).toEqual([])
})
