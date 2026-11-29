import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pierreDark from '@pierre/theme/pierre-dark-soft'
import pierreLight from '@pierre/theme/pierre-light-soft'
import type { Locator } from '@playwright/test'
import { expect, test } from './fixtures.js'

function backgroundPixel(locator: Locator) {
  return locator.evaluate((element) => {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')!
    const layers = []
    for (let node: Element | null = element; node; node = node.parentElement) {
      layers.unshift(getComputedStyle(node).backgroundColor)
    }
    for (const layer of layers) {
      context.fillStyle = layer
      context.fillRect(0, 0, 1, 1)
    }
    return Array.from(context.getImageData(0, 0, 1, 1).data)
  })
}

test('tab and graph actions reveal a filled overlay on hover in light mode', async ({
  page,
  app,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto(app.url)
  await page.locator('[data-section="repository"]').click()
  await page
    .locator('#gitna-repository-tree__tree')
    .getByRole('treeitem', { name: 'main.txt', exact: true })
    .click()
  await page.locator('[data-section="graph"]').click()

  const tab = page.getByRole('tab', { name: 'main.txt', exact: true })
  const close = page.getByRole('button', { name: 'Close main.txt', exact: true })
  const commit = page.locator('[data-graph-disclosure]').filter({ hasText: 'merge feature' })
  const actions = page.getByRole('button', { name: 'Actions for merge feature', exact: true })

  for (const [row, action] of [
    [tab, close],
    [commit, actions],
  ] as const) {
    await page.getByRole('button', { name: 'Theme settings' }).hover()
    const overlay = action.locator('..')
    await expect(overlay).toHaveCSS('opacity', '0')
    const rowBounds = (await row.boundingBox())!
    expect((await action.boundingBox())!.x).toBeLessThan(rowBounds.x + rowBounds.width)
    await row.hover()
    await expect(overlay).toHaveCSS('opacity', '1')
    await expect(overlay).toHaveCSS('background-image', 'none')
    await expect(action).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    expect(await row.boundingBox()).toEqual(rowBounds)
  }
})

for (const colorScheme of ['light', 'dark'] as const) {
  test(`theme picker controls show hover feedback in ${colorScheme} mode`, async ({
    page,
    app,
  }) => {
    await page.emulateMedia({ colorScheme })
    await page.goto(app.url)
    await expect(page.locator('html')).toHaveCSS('color-scheme', colorScheme)

    const expectHoverFill = async (control: Locator) => {
      const resting = await backgroundPixel(control)
      await control.hover()
      await expect.poll(() => backgroundPixel(control)).not.toEqual(resting)
    }

    const trigger = page.getByRole('button', { name: 'Theme settings' })
    await expectHoverFill(trigger)
    await trigger.click()

    const menu = page.getByRole('menu')
    await expectHoverFill(menu.getByRole('button', { name: 'Light', exact: true }))
    const themeList = menu.getByRole('menuitem', { name: 'pierre-light-soft' })
    await expectHoverFill(themeList)
    await themeList.click()

    await menu.getByRole('menuitem', { name: 'Light theme' }).hover()
    const selected = menu.getByRole('menuitemradio', { checked: true })
    await expectHoverFill(selected)
  })
}

test('the open editor and repository tree follow a dark to light theme round trip', async ({
  page,
  app,
}) => {
  writeFileSync(join(app.repo, 'theme.ts'), 'export const answer = 42\n')
  await page.goto(app.url)

  const chooseTheme = async (name: 'Dark' | 'Light') => {
    const trigger = page.getByRole('button', { name: 'Theme settings' })
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await trigger.click()
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    await menu.getByRole('button', { name, exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  }

  await chooseTheme('Light')

  await page.locator('[data-section="repository"]').click()
  const tree = page.locator('#gitna-repository-tree__tree')
  const unchangedFile = tree.getByRole('treeitem', { name: 'feature.txt', exact: true })
  const expectTreeColor = async (color: string) => {
    const resolvedColor = await page.evaluate((value) => {
      const swatch = document.createElement('span')
      swatch.style.color = value
      document.body.append(swatch)
      const computed = getComputedStyle(swatch).color
      swatch.remove()
      return computed
    }, color)
    await expect(unchangedFile).toHaveCSS('color', resolvedColor)
  }
  await expectTreeColor(pierreLight.colors['sideBar.foreground'])
  await tree.getByRole('treeitem', { name: 'theme.ts', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'theme.ts' })).toBeVisible()

  const codeSurface = page.locator('diffs-container').first()
  const background = () =>
    codeSurface.evaluate((element) => getComputedStyle(element).backgroundColor)
  const lightBackground = await background()

  await chooseTheme('Dark')
  await expect.poll(background).not.toBe(lightBackground)
  await expectTreeColor(pierreDark.colors['sideBar.foreground'])

  await chooseTheme('Light')
  await expect.poll(background).toBe(lightBackground)
  await expectTreeColor(pierreLight.colors['sideBar.foreground'])
})
