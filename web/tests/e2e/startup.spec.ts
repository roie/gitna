import { execFileSync } from 'node:child_process'
import { expect, test } from './fixtures.js'

test('startup enables current repository actions before the exact file count', async ({
  page,
  app,
}) => {
  let releaseCount!: () => void
  const pendingCount = new Promise<void>((resolve) => {
    releaseCount = resolve
  })
  let requested = false
  await page.route('**/api/v1/files/count?*', async (route) => {
    requested = true
    await pendingCount
    const generation = Number(new URL(route.request().url()).searchParams.get('generation'))
    await route.fulfill({ json: { generation, total: 59 } })
  })
  try {
    await page.goto(app.url)
    await expect.poll(() => requested).toBe(true)
    await expect(page.getByRole('region', { name: 'Review', exact: true })).toHaveAttribute(
      'data-connection-state',
      'connected',
    )
    await expect(page.getByRole('button', { name: 'Open command palette' })).toBeEnabled()
    await expect(
      page.getByRole('button', { name: 'Stage file modified.txt', exact: true }),
    ).toBeEnabled()
    await page.getByRole('button', { name: 'Stage file modified.txt', exact: true }).click()
    await expect
      .poll(() =>
        execFileSync('git', ['show', ':modified.txt'], { cwd: app.repo, encoding: 'utf8' }),
      )
      .toBe('unstaged change\n')
    releaseCount()
    await expect(page.locator('[data-section="repository"] .section-count')).toHaveAttribute(
      'title',
      '59 files in Repository',
    )
  } finally {
    releaseCount()
  }
})

test('the workbench first paints in the dark theme on a fresh dark-mode load', async ({
  page,
  app,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.route('**/pierre-dark-soft-*.js', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    await route.continue()
  })
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      if (document.querySelector('[aria-label="Open command palette"]') == null) return
      observer.disconnect()
      Object.assign(window, {
        firstPaintBackground: getComputedStyle(document.body).backgroundColor,
      })
    }).observe(document, { childList: true, subtree: true })
  })
  await page.goto(app.url)
  await expect(page.getByRole('button', { name: 'Open command palette' })).toBeVisible()
  const final = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
  expect(
    await page.evaluate(() => (window as { firstPaintBackground?: string }).firstPaintBackground),
  ).toBe(final)
})

test('header actions stay enabled while the page first connects', async ({ page, app }) => {
  await page.addInitScript(() => {
    const seen: string[] = []
    new MutationObserver(() => {
      const button = document.querySelector<HTMLButtonElement>(
        '[aria-label="Reveal folder in file manager"]',
      )
      if (button != null && seen.at(-1) !== String(button.disabled))
        seen.push(String(button.disabled))
    }).observe(document, { childList: true, subtree: true, attributes: true })
    Object.assign(window, { revealDisabledStates: seen })
  })
  await page.goto(app.url)
  await expect(page.getByRole('button', { name: 'Reveal folder in file manager' })).toBeEnabled()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Reveal folder in file manager' })).toBeEnabled()
  expect(
    await page.evaluate(() => (window as { revealDisabledStates?: string[] }).revealDisabledStates),
  ).toEqual(['false'])
})
