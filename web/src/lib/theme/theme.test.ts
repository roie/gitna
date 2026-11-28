import pierreDark from '@pierre/theme/pierre-dark'
import pierreLight from '@pierre/theme/pierre-light'
import type { ThemeLike } from '@pierre/theming'
import { shikiThemes } from '@pierre/theming/themes'
import { colorUtils, normalizeThemeColors } from '@pierre/theming/color'
import { describe, expect, it } from 'vite-plus/test'

import { tokens } from './theme'

async function loadDracula(): Promise<ThemeLike> {
  const descriptor = shikiThemes.getTheme('dracula')
  if (descriptor == null) throw new Error('dracula is not registered')
  const loaded = await descriptor.load()
  return 'default' in loaded ? loaded.default : loaded
}

const cases = [
  ['pierre-dark', Promise.resolve(pierreDark as ThemeLike)],
  ['pierre-light', Promise.resolve(pierreLight as ThemeLike)],
  ['dracula', loadDracula()],
] as const

describe('root theme tokens', () => {
  for (const [name, themePromise] of cases) {
    it(`derives the A4 mapping for ${name}`, async () => {
      const theme = await themePromise
      const result = tokens(theme)
      const normalized = normalizeThemeColors(theme).colors ?? {}
      const background = normalized['sideBar.background'] ?? theme.bg ?? ''
      const foreground =
        colorUtils.pickReadableForeground(background, [
          theme.colors?.['sideBar.foreground'],
          theme.colors?.['editor.foreground'],
          theme.fg,
        ]) ??
        theme.fg ??
        ''

      expect(result['--background']).toBe(background)
      expect(result['--sidebar']).toBe(background)
      expect(result['--gitna-sidebar-bg']).toBe(background)
      expect(result['--popover']).toBe(`color-mix(in srgb, ${foreground} 7%, ${background})`)
      expect(result['--destructive']).toBeTruthy()
      expect(result['--gitna-git-added']).toBeTruthy()
      expect(result['color-scheme']).toBe(theme.type)
      expect(Object.values(result).every((value) => value.trim().length > 0)).toBe(true)
    })
  }

  it('takes status, warning and highlight colors from the theme when it defines them', () => {
    const theme: ThemeLike = {
      bg: '#101010',
      fg: '#f0f0f0',
      type: 'dark',
      colors: {
        'gitDecoration.untrackedResourceForeground': '#00ff00',
        'gitDecoration.renamedResourceForeground': '#0000ff',
        'editorWarning.foreground': '#ffaa00',
        'list.highlightForeground': '#ff00ff',
        focusBorder: '#123456',
      },
    }
    const result = tokens(theme)
    expect(result['--gitna-git-untracked']).toBe('#00ff00')
    expect(result['--gitna-git-renamed']).toBe('#0000ff')
    expect(result['--gitna-warning']).toBe('#ffaa00')
    expect(result['--gitna-list-highlight']).toBe('#ff00ff')
    expect(result['--gitna-highlight']).toBe('#123456')
    expect(result['--gitna-lane-1']).toBe(result['--gitna-highlight'])
    expect(result['--gitna-alert-note']).toBe('#4493f8')
  })

  it('uses the theme input colors and skips a transparent focus outline', () => {
    const result = tokens({
      bg: '#ffffff',
      fg: '#101010',
      type: 'light',
      colors: {
        'input.background': '#f5f5f5',
        'input.border': '#d4d4d4',
        'list.focusOutline': '#00000000',
        focusBorder: '#009fff',
      },
    })
    expect(result['--input-background']).toBe('#f5f5f5')
    expect(result['--input-border']).toBe('#d4d4d4')
    expect(result['--ring']).toBe('#009fff')
  })

  it('takes tab, editor, menu and selection text from their own theme keys', () => {
    const result = tokens({
      bg: '#141414',
      fg: '#d4d4d4',
      type: 'dark',
      colors: {
        'sideBar.background': '#141414',
        'sideBar.foreground': '#8a8a8a',
        'editor.foreground': '#d4d4d4',
        'tab.activeForeground': '#e0e0e0',
        'tab.inactiveForeground': '#636363',
        'dropdown.foreground': '#cccccc',
        'list.activeSelectionForeground': '#f0f0f0',
      },
    })
    expect(result['--foreground']).toBe('#8a8a8a')
    expect(result['--editor-foreground']).toBe('#d4d4d4')
    expect(result['--tab-foreground']).toBe('#e0e0e0')
    expect(result['--tab-inactive-foreground']).toBe('#636363')
    expect(result['--popover-foreground']).toBe('#cccccc')
    expect(result['--accent-foreground']).toBe('#f0f0f0')
  })

  it('keeps theme text readable when a key is unreadable on its surface', () => {
    const result = tokens({
      bg: '#141414',
      fg: '#d4d4d4',
      type: 'dark',
      colors: { 'sideBar.background': '#141414', 'tab.activeForeground': '#161616' },
    })
    expect(result['--tab-foreground']).toBe(result['--editor-foreground'])
  })

  it('falls back to the neutral palette for a theme without colors', () => {
    expect(tokens({})).toEqual(tokens({ bg: '#ffffff', fg: '#0a0a0a', type: 'light' }))
    expect(tokens({})['--background']).toBe('#ffffff')
  })
})
