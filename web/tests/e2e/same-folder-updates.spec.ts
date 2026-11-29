import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page, Route } from '@playwright/test'
import { expect, test } from './fixtures.js'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

async function holdReads(page: Page, pattern: RegExp) {
  const held: Route[] = []
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(pattern, async (route) => {
    held.push(route)
    await released
    await route.continue().catch(() => undefined)
  })
  return { held, release }
}

for (const held of ['graph', 'stashes', 'tags', 'branches'] as const) {
  test(`checkout updates every other pane while ${held} is still loading`, async ({
    page,
    app,
  }) => {
    git(app.repo, 'stash', '-q', '--include-untracked')
    git(app.repo, 'switch', '-qc', 'extra')
    writeFileSync(join(app.repo, 'extra.txt'), 'extra\n')
    git(app.repo, 'add', '--', 'extra.txt')
    git(app.repo, 'commit', '-qm', 'add extra')
    git(app.repo, 'switch', '-q', 'main')
    git(app.repo, 'stash', 'pop', '-q')
    await page.goto(app.url)
    await page.locator('[data-section="repository"]').click()
    const repositoryTree = page.locator('#gitna-repository-tree__tree')
    await expect(
      repositoryTree.getByRole('treeitem', { name: 'main.txt', exact: true }),
    ).toBeVisible()
    await expect(
      repositoryTree.getByRole('treeitem', { name: 'extra.txt', exact: true }),
    ).toHaveCount(0)
    await page.getByRole('button', { name: 'Switch branch · main' }).click()
    await page
      .getByRole('menuitem', { name: /^extra/ })
      .first()
      .click()
    const target = page.getByRole('menuitem', { name: 'Switch to branch' })
    await expect(target).toBeEnabled()
    const reads = await holdReads(page, new RegExp(`/api/v1/(${held})(\\?|$)`))
    try {
      await target.click()
      await expect(
        repositoryTree.getByRole('treeitem', { name: 'extra.txt', exact: true }),
      ).toBeVisible()
      await expect(page.locator('[data-section="workflow"] .section-title')).toHaveText('extra')
      await expect(page.getByRole('button', { name: 'Switch branch · extra' })).toBeVisible()
      expect(reads.held.length).toBeGreaterThan(0)
    } finally {
      reads.release()
    }
    await expect(page.getByRole('button', { name: 'Switch branch · extra' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Refresh Graph' })).toBeEnabled()
  })
}

test('stash pop updates Changes before the graph, branches and tags return', async ({
  page,
  app,
}) => {
  writeFileSync(join(app.repo, 'main.txt'), 'stashed change\n')
  git(app.repo, 'stash', 'push', '-qm', 'park main', '--', 'main.txt')
  await page.goto(app.url)
  const changes = page.locator('#gitna-unstaged-tree__tree')
  await expect(changes.getByRole('treeitem', { name: 'modified.txt', exact: true })).toBeVisible()
  await expect(changes.getByRole('treeitem', { name: 'main.txt', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'More actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Stashes…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Stashes', exact: true })
  const pop = dialog.getByRole('button', { name: 'Pop', exact: true })
  await expect(pop).toBeEnabled()
  const reads = await holdReads(page, /\/api\/v1\/(graph|branches|tags)(\?|$)/)
  try {
    await pop.click()
    await expect(changes.locator('[data-item-path="main.txt"]')).toBeVisible()
    expect(reads.held.length).toBeGreaterThan(0)
  } finally {
    reads.release()
  }
  await expect(dialog.getByText(/Another operation is in progress/)).toHaveCount(0)
})

for (const dirty of [false, true]) {
  test(`an open tab for a file deleted by checkout (${dirty ? 'unsaved changes' : 'no unsaved changes'})`, async ({
    page,
    app,
  }) => {
    git(app.repo, 'switch', '-qc', 'nofile')
    git(app.repo, 'rm', '-q', '--', 'main.txt')
    git(app.repo, 'commit', '-qm', 'drop main.txt')
    git(app.repo, 'switch', '-q', 'main')
    await page.goto(app.url)
    await page.locator('[data-section="repository"]').click()
    await page
      .locator('#gitna-repository-tree__tree')
      .getByRole('treeitem', { name: 'main.txt', exact: true })
      .click()
    const editor = page.getByRole('textbox', { name: 'main.txt', exact: true })
    await expect(editor).toBeVisible()
    if (dirty) {
      await editor.click()
      await page.keyboard.press('Control+End')
      await page.keyboard.insertText(' draft')
    }
    git(app.repo, 'switch', '-q', 'nofile')
    expect(existsSync(join(app.repo, 'main.txt'))).toBe(false)
    const alert = page.getByRole('alert')
    await expect(alert.first()).toContainText(
      dirty ? 'no longer exists on disk. Your unsaved changes are kept' : 'no longer available',
    )
    if (dirty) {
      await expect(editor).toContainText('draft')
      await expect(page.getByRole('tab', { name: /main\.txt Unsaved changes/ })).toBeVisible()
      await expect(page.locator('span[data-connection-state]')).toHaveAttribute(
        'data-connection-state',
        'connected',
      )
      await page.keyboard.press('Control+s')
      await expect(
        page.getByText('main.txt no longer exists on disk, so it was not saved.', { exact: false }),
      ).toBeVisible()
      expect(existsSync(join(app.repo, 'main.txt'))).toBe(false)
      await expect(editor).toContainText('draft')
    }
  })
}
