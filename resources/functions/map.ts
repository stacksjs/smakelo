import type { TsMap, vectorTileLayer } from 'ts-maps'
import { basemapStyle, DARK, deliveryBasemapStyle, LIGHT } from './basemap-style'

/**
 * The basemap, powered by `ts-maps`'s delivery style and Tipami's self-hosted
 * z0-z14 vector tile server (`/api/tiles/{z}/{x}/{y}.pbf`).
 *
 * Bundled z0-z13 tiles come straight off disk in `public/tiles/`, while z14
 * street-level detail tiles (individual building footprints, residential street
 * names, and neighborhood POIs) are read once from OpenFreeMap's public planet
 * archive and cached permanently under `storage/tiles/`.
 */
export const TILES = '/api/tiles/{z}/{x}/{y}.pbf'
export const MAX_ZOOM = 14

function resolveTheme(systemDark: boolean): 'light' | 'dark' {
  const explicit = typeof document !== 'undefined' ? document.documentElement?.dataset?.theme : undefined
  if (explicit === 'dark')
    return 'dark'
  if (explicit === 'light')
    return 'light'
  return systemDark ? 'dark' : 'light'
}

/**
 * Add the delivery basemap and keep it synchronized with both Tipami's manual
 * theme switcher (`data-theme`) and the OS color scheme (`prefers-color-scheme`).
 */
export function basemap(vectorTileLayerFactory: typeof vectorTileLayer, map: TsMap, element: HTMLElement): void {
  const systemTheme = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null
  let currentTheme = resolveTheme(systemTheme?.matches ?? false)

  const syncChrome = (theme: 'light' | 'dark') => {
    const palette = theme === 'dark' ? DARK : LIGHT
    element.style.background = palette.background
    element.classList.toggle('tsmap-dark', theme === 'dark')
  }

  const useStyleApi = typeof (map as any).setStyle === 'function'
  let fallbackLayer: ReturnType<typeof vectorTileLayer> | null = null

  const applyTheme = (theme: 'light' | 'dark') => {
    syncChrome(theme)
    if (useStyleApi) {
      map.setStyle(deliveryBasemapStyle(theme, TILES, MAX_ZOOM))
    }
    else if (fallbackLayer) {
      fallbackLayer.setStyleLayers(basemapStyle(theme === 'dark' ? DARK : LIGHT))
    }
  }

  syncChrome(currentTheme)
  if (useStyleApi) {
    map.setStyle(deliveryBasemapStyle(currentTheme, TILES, MAX_ZOOM))
  }
  else {
    fallbackLayer = vectorTileLayerFactory({
      url: TILES,
      sourceMaxZoom: MAX_ZOOM,
      maxZoom: 19,
      renderer: 'canvas2d',
      layers: basemapStyle(currentTheme === 'dark' ? DARK : LIGHT),
    })
    fallbackLayer.addTo(map)
  }

  function refreshTheme(): void {
    const next = resolveTheme(systemTheme?.matches ?? false)
    if (next === currentTheme)
      return
    currentTheme = next
    applyTheme(next)
  }

  systemTheme?.addEventListener('change', refreshTheme)
  const observer = typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement
    ? new MutationObserver(refreshTheme)
    : null
  observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

  map.once('unload', () => {
    systemTheme?.removeEventListener('change', refreshTheme)
    observer?.disconnect()
  })
}
