export type ThemePreference = 'system' | 'light' | 'dark'

const THEME_KEY = 'tipami.theme'

export function readThemePreference(): ThemePreference {
  try {
    const saved = globalThis.localStorage?.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark' || saved === 'system')
      return saved
  }
  catch {}
  return 'system'
}

export function applyThemePreference(mode: ThemePreference): ThemePreference {
  const root = globalThis.document?.documentElement
  if (root) {
    if (mode === 'system')
      root.removeAttribute('data-theme')
    else
      root.setAttribute('data-theme', mode)
  }
  try {
    if (mode === 'system')
      globalThis.localStorage?.removeItem(THEME_KEY)
    else
      globalThis.localStorage?.setItem(THEME_KEY, mode)
  }
  catch {}
  return mode
}

export function cycleThemePreference(current: ThemePreference): ThemePreference {
  const next: ThemePreference = current === 'system' ? 'dark' : current === 'dark' ? 'light' : 'system'
  return applyThemePreference(next)
}
