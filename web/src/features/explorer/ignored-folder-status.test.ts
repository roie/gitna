import { preloadFileTree } from '@pierre/trees/ssr'
import { describe, expect, it } from 'vite-plus/test'

const paths = ['web/', 'web/app.ts', 'web/node_modules/', 'web/node_modules/dep.js']

const markedFolder = /<[^<>]*data-item-contains-git-change="true"/

function render(gitStatus: Parameters<typeof preloadFileTree>[0]['gitStatus']) {
  return preloadFileTree({
    paths,
    gitStatus,
    initialExpandedPaths: ['web/', 'web/node_modules/'],
  }).shadowHtml
}

describe('Explorer folder status dot', () => {
  it('is not shown for a folder that contains only ignored entries', () => {
    const html = render([{ path: 'web/node_modules/', status: 'ignored' }])
    expect(html).toContain('data-item-git-status="ignored"')
    expect(html).not.toMatch(markedFolder)
  })

  it('is shown for a folder that contains a change', () => {
    const html = render([
      { path: 'web/node_modules/', status: 'ignored' },
      { path: 'web/app.ts', status: 'modified' },
    ])
    expect(html).toMatch(markedFolder)
  })
})
