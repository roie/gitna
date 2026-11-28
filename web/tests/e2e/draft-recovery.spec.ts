import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures.js'

for (const action of ['discard', 'save'] as const) {
  for (const pending of [false, true]) {
    test(`recovered draft ${action} removes both backups with ${pending ? 'pending' : 'completed'} writes`, async ({
      page,
      app,
    }) => {
      await page.goto(app.url)
      expect(
        await page.evaluate(async () => {
          const response = await fetch('api/v1/drafts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              schema: 1,
              documentId: 'recovery-source',
              clientId: 'client',
              label: 'Recovered test',
              revision: 3,
              contents: 'recovered text',
              updatedAt: new Date().toISOString(),
            }),
          })
          return response.status
        }),
      ).toBe(200)
      await page.reload()
      const recovery = page.getByRole('dialog', { name: 'Recover unsaved documents' })
      await expect(recovery).toBeVisible()

      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      await page.route('**/api/v1/drafts', async (route) => {
        if (pending && route.request().method() === 'POST') await gate
        await route.continue()
      })
      const backupRequest = page.waitForRequest(
        (request) => request.method() === 'POST' && request.url().endsWith('/api/v1/drafts'),
      )
      const backupResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && response.url().endsWith('/api/v1/drafts'),
      )
      await recovery.getByRole('button', { name: 'Restore copy' }).click()
      const backup = (await backupRequest).postDataJSON() as { documentId: string }
      expect(backup.documentId).not.toBe('recovery-source')
      const draftsURL = new URL('api/v1/drafts', app.url).href
      if (!pending) {
        expect((await backupResponse).status()).toBe(200)
        expect(
          (await (await page.request.get(draftsURL)).json())
            .map((record: { documentId: string }) => record.documentId)
            .sort(),
        ).toEqual(['recovery-source', backup.documentId].sort())
      }

      const deletes: string[] = []
      page.on('request', (request) => {
        if (request.method() === 'DELETE' && request.url().includes('/api/v1/drafts')) {
          deletes.push(new URL(request.url()).searchParams.get('documentId')!)
        }
      })
      const tab = page.getByRole('tab', { name: 'Recovered test (Recovered)', includeHidden: true })
      if (action === 'discard') {
        await page.getByRole('button', { name: 'Close untitled:' }).click()
        await page
          .getByRole('dialog', { name: 'Save changes before closing?' })
          .getByRole('button', { name: "Don't Save", exact: true })
          .click()
      } else {
        await page.getByRole('button', { name: 'Save', exact: true }).click()
        const saveAs = page.getByRole('dialog', { name: 'Save As' })
        await saveAs
          .getByRole('textbox', { name: 'Repository-relative path' })
          .fill('recovered.txt')
        await saveAs.getByRole('button', { name: 'Save', exact: true }).click()
        await expect
          .poll(() => readFileSync(join(app.repo, 'recovered.txt'), 'utf8'))
          .toBe('recovered text')
      }
      if (pending) {
        expect(deletes).toEqual([])
        await expect(tab).toBeVisible()
        release()
        expect((await backupResponse).status()).toBe(200)
      }
      await expect(tab).toHaveCount(0)
      expect(deletes.sort()).toEqual(['recovery-source', backup.documentId].sort())
      expect(await (await page.request.get(draftsURL)).json()).toEqual([])
      const reloadedDrafts = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' && response.url().endsWith('/api/v1/drafts'),
      )
      await page.reload()
      expect(await (await reloadedDrafts).json()).toEqual([])
      await expect(recovery).toHaveCount(0)
    })
  }
}
