import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import type { RegionBox } from '../Actions/Business/regions'
import { defineCommand, log } from '@stacksjs/cli'
import { ALL_BUSINESSES } from '../../database/data/businesses'
import { REGIONS } from '../Actions/Business/regions'
import { latestPlanetArchiveUrl } from '../Actions/Tiles/serve'

/** Bundled vector tiles committed in `public/tiles/`; z14 detail tiles are cached in `storage/tiles/` on demand or via `--max-zoom=14`. */
const MAX_ZOOM = 13
const REGION_PADDING = 0.08
/** Keep the viewport around listings that sit outside the regional import bounds. */
const LISTING_PADDING = 0.04

function tileX(longitude: number, zoom: number): number {
  return Math.floor(((longitude + 180) / 360) * 2 ** zoom)
}

function tileY(latitude: number, zoom: number): number {
  const radians = latitude * Math.PI / 180
  return Math.floor((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2 * 2 ** zoom)
}

export function requiredMapTiles(maxZoom: number = MAX_ZOOM): Set<string> {
  const wanted = new Set<string>()

  function include(box: RegionBox, padding: number): void {
    for (let zoom = 0; zoom <= maxZoom; zoom++) {
      const west = tileX(box.west - padding, zoom)
      const east = tileX(box.east + padding, zoom)
      const north = tileY(box.north + padding, zoom)
      const south = tileY(box.south - padding, zoom)
      for (let x = west; x <= east; x++) {
        for (let y = north; y <= south; y++)
          wanted.add(`${zoom}/${x}/${y}`)
      }
    }
  }

  for (const { box } of REGIONS)
    include(box, REGION_PADDING)

  for (const { latitude, longitude } of ALL_BUSINESSES)
    include({ south: latitude, north: latitude, west: longitude, east: longitude }, LISTING_PADDING)

  return wanted
}

function writeAtomically(file: string, contents: string | Uint8Array): void {
  const temporary = `${file}.${randomUUID()}.tmp`
  mkdirSync(dirname(file), { recursive: true })
  try {
    writeFileSync(temporary, contents)
    renameSync(temporary, file)
  }
  finally {
    rmSync(temporary, { force: true })
  }
}

export default defineCommand({
  name: 'build:tiles',
  description: 'Build the self-hosted map tile collection from OpenFreeMap’s public archive',
  options: {
    '--refresh': 'Replace existing tiles with the current archive version',
    '--max-zoom': 'Highest zoom level to pre-warm (13 writes public/tiles, 14 caches z14 into storage/tiles)',
  },
  async handle({ refresh, maxZoom }) {
    const targetZoom = maxZoom ? Math.min(14, Math.max(0, Number(maxZoom) || MAX_ZOOM)) : MAX_ZOOM
    const outRoot = join(process.cwd(), 'public/tiles')
    const cacheRoot = join(process.cwd(), 'storage/tiles')
    const wanted = requiredMapTiles(targetZoom)
    const destFor = (key: string): string => Number(key.split('/')[0]) > MAX_ZOOM ? join(cacheRoot, `${key}.pbf`) : join(outRoot, `${key}.pbf`)
    const missing = [...wanted].filter(key => refresh || !existsSync(destFor(key)))

    if (missing.length > 0) {
      // Read byte ranges from the published self-hosting archive. The live
      // OpenFreeMap tile server is intended for interactive map requests.
      const { FetchSource, PMTiles, TileType } = await import('pmtiles')
      const url = await latestPlanetArchiveUrl()
      const source = new FetchSource(url, new Headers({ 'User-Agent': 'Tipami map build (https://tipami.org)' }))
      const archive = new PMTiles(source)
      const header = await archive.getHeader()
      if (header.tileType !== TileType.Mvt || header.minZoom !== 0 || header.maxZoom < targetZoom)
        throw new Error('The OpenFreeMap archive does not contain the required vector tile zoom levels')

      log.info(`Reading ${missing.length} tiles from ${url}`)
      for (const [index, key] of missing.entries()) {
        const [zoom, x, y] = key.split('/').map(Number) as [number, number, number]
        const tile = await archive.getZxy(zoom, x, y, AbortSignal.timeout(30_000))
        if (!tile)
          throw new Error(`The OpenFreeMap planet archive is missing tile ${key}`)

        writeAtomically(destFor(key), new Uint8Array(tile.data))
        if ((index + 1) % 50 === 0)
          log.info(`Read ${index + 1} of ${missing.length} tiles`)
      }
    }

    writeAtomically(join(outRoot, 'meta.json'), `${JSON.stringify({ maxzoom: MAX_ZOOM, tiles: requiredMapTiles(MAX_ZOOM).size }, null, 2)}\n`)
    log.success(`${wanted.size} map tiles ready through z${targetZoom} (${missing.length} updated)`)
  },
})
