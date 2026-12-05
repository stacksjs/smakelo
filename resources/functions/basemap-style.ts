import { styles } from 'ts-maps'

/**
 * The basemap's cartography, powered directly by `ts-maps`'s built-in
 * architectural `delivery` style (light & dark).
 *
 * Crisp cool-grey land, pure-white zoom-scaled corridors with soft casings,
 * outlined 2D building footprints, bold uppercase street names, and muted
 * monochrome slate POI badges so delivery pins and live status cards lead.
 */

export type Palette = typeof styles.DELIVERY_LIGHT

export const DARK: Palette = styles.DELIVERY_DARK
export const LIGHT: Palette = styles.DELIVERY_LIGHT

/**
 * The page's own typeface, so the map is set in the same face as the words
 * around it.
 */
const FONT = ['Geist', 'ui-sans-serif', 'system-ui', 'sans-serif']
const FONT_SEMIBOLD = ['Geist Semibold', 'ui-sans-serif', 'system-ui', 'sans-serif']

/**
 * Build the complete MapLibre/ts-maps delivery style specification for a theme.
 */
export function deliveryBasemapStyle(
  theme: 'light' | 'dark',
  tiles: string = '/api/tiles/{z}/{x}/{y}.pbf',
  maxzoom: number = 14,
) {
  return styles.delivery({
    tiles,
    theme,
    maxzoom,
    tileSize: 256,
    fonts: {
      regular: FONT,
      semibold: FONT_SEMIBOLD,
      italic: FONT,
    },
  })
}

/**
 * Backwards-compatible layer array helper for callers mounting a standalone
 * `VectorTileMapLayer`.
 */
export function basemapStyle(palette: Palette): any[] {
  const theme: 'light' | 'dark' = palette === DARK ? 'dark' : 'light'
  const spec = deliveryBasemapStyle(theme)
  return spec.layers
    .filter((layer: any) => layer.type !== 'background')
    .map((layer: any) => ({
      id: layer.id,
      type: layer.type,
      sourceLayer: layer['source-layer'],
      minzoom: layer.minzoom,
      maxzoom: layer.maxzoom,
      filter: layer.filter,
      paint: layer.paint,
      layout: layer.layout,
    }))
}
