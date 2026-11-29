import type { Palette } from './basemap-style'
import type { TsMap, vectorTileLayer } from 'ts-maps'
import { basemapStyle, DARK, LIGHT } from './basemap-style'

/**
 * The basemap.
 *
 * Vector tiles drawn in the browser, not a picture of somebody else's map.
 *
 * Every raster basemap this went through failed the same way. OpenStreetMap's
 * own is drawn to be read on its own and fought the photographs beside it;
 * desaturating it in CSS made it quieter without making it better, and could
 * not touch a 256px image on a display with twice the pixels. Wikimedia's is
 * sharp at @2x and still a picture: its colours and its typeface were decided
 * when the tile was drawn, so dark mode could only ever be an inversion.
 *
 * Vector tiles carry the geometry and leave the drawing to us. The palettes
 * are in ./basemap-style, and the labels are set in the page's own typeface,
 * because the glyphs are rasterised from a browser font rather than shipped as
 * pictures of letters.
 *
 * The tiles are ours too. They were fetched once by `buddy build:tiles` and
 * are served from this origin, so no third party sits in the request path of
 * a map - nothing to rate-limit us, change its terms, or go down for data that
 * does not change. The data underneath is OpenStreetMap's, under ODbL, which
 * is what the line beneath every map credits.
 *
 * `MAX_ZOOM` is the deepest zoom stored. Past it the map overzooms, which for
 * vector tiles means drawing the same geometry larger rather than magnifying a
 * bitmap: sharp, with the detail the stored zoom had.
 */
const TILES = '/tiles/{z}/{x}/{y}.pbf'
const MAX_ZOOM = 13

/**
 * Add the basemap, and keep it on the right side of the theme.
 *
 * The ground colour is the element's own background rather than a layer: the
 * tiles paint what is on the land, and what is under all of it is one flat
 * colour that should be there before a single tile arrives.
 */
export function basemap(vectorTileLayerFactory: typeof vectorTileLayer, map: TsMap, element: HTMLElement): void {
  const systemTheme = matchMedia('(prefers-color-scheme: dark)')
  const initialPalette = systemTheme.matches ? DARK : LIGHT
  const paint = (palette: Palette) => { element.style.background = palette.land }
  paint(initialPalette)

  const layer = vectorTileLayerFactory({
    url: TILES,
    // Past this there are no tiles to fetch; the grid keeps going and draws a
    // slice of the deepest ancestor, which is what every vector map does.
    sourceMaxZoom: MAX_ZOOM,
    maxZoom: 19,
    renderer: 'canvas2d',
    layers: basemapStyle(initialPalette),
  })

  layer.addTo(map)

  function updateTheme(event: MediaQueryListEvent): void {
    const palette = event.matches ? DARK : LIGHT
    paint(palette)
    layer.setStyleLayers(basemapStyle(palette))
  }

  systemTheme.addEventListener('change', updateTheme)
  map.once('unload', () => systemTheme.removeEventListener('change', updateTheme))
}
