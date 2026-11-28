import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, startGitna, stopGitna, test } from './fixtures.js'

test('launching with a file path opens its repository with that file selected', async ({
  page,
  app,
}) => {
  mkdirSync(join(app.repo, 'docs'))
  writeFileSync(join(app.repo, 'docs', 'guide.md'), '# Guide\n')
  const launched = await startGitna(
    process.env.GITNA_E2E_BINARY!,
    app.repo,
    process.env,
    join(app.repo, 'docs', 'guide.md'),
  )
  try {
    expect(new URL(launched.url).searchParams.get('open')).toBe('docs/guide.md')
    await page.goto(launched.url)
    await expect(page.getByRole('tab', { name: 'guide.md', exact: true })).toBeVisible()
    expect(new URL(page.url()).searchParams.has('open')).toBe(false)
  } finally {
    await stopGitna(launched.child)
  }
})
