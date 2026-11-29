import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import type { RegionBox } from '../Actions/Business/regions'
import { defineCommand, log } from '@stacksjs/cli'
import { ALL_BUSINESSES } from '../../database/data/businesses'
import { REGIONS } from '../Actions/Business/regions'

/** Stores vector detail for streets and lets the browser overzoom it. */
const MAX_ZOOM = 13
const REGION_PADDING = 0.08
/** Keep the viewport around listings that sit outside the regional import bounds. */
const LISTING_PADDING = 0.04
const ARCHIVE_BUCKET = 'https://btrfs.openfreemap.com'

function tileX(longitude: number, zoom: number): number {
  return Math.floor(((longitude + 180) / 360) * 2 ** zoom)
}

function tileY(latitude: number, zoom: number): number {
  const radians = latitude * Math.PI / 180
  return Math.floor((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2 * 2 ** zoom)
}

export function requiredMapTiles(): Set<string> {
  const wanted = new Set<string>()

  function include(box: RegionBox, padding: number): void {
    for (let zoom = 0; zoom <= MAX_ZOOM; zoom++) {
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

async function latestPlanetArchive(): Promise<string> {
  const index = await fetch(`${ARCHIVE_BUCKET}/files.txt`, { signal: AbortSignal.timeout(30_000) })
  if (!index.ok)
    throw new Error(`OpenFreeMap archive index returned HTTP ${index.status}`)

  const entries = new Set((await index.text()).split(/\s+/))
  const archive = [...entries]
    .filter(path => /^areas\/planet\/\d{8}_\d{6}_pt\/tiles\.pmtiles$/.test(path))
    .filter(path => entries.has(`${dirname(path)}/done`))
    .sort()
    .at(-1)
  if (!archive)
    throw new Error('OpenFreeMap has no completed planet archive in its index')

  return `${ARCHIVE_BUCKET}/${archive}`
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
  },
  async handle({ refresh }) {
    const outRoot = join(process.cwd(), 'public/tiles')
    const wanted = requiredMapTiles()
    const missing = [...wanted].filter(key => refresh || !existsSync(join(outRoot, `${key}.pbf`)))

    if (missing.length > 0) {
      // Read byte ranges from the published self-hosting archive. The live
      // OpenFreeMap tile server is intended for interactive map requests.
      const { FetchSource, PMTiles, TileType } = await import('pmtiles')
      const url = await latestPlanetArchive()
      const source = new FetchSource(url, new Headers({ 'User-Agent': 'Tipami map build (https://tipami.org)' }))
      const archive = new PMTiles(source)
      const header = await archive.getHeader()
      if (header.tileType !== TileType.Mvt || header.minZoom !== 0 || header.maxZoom < MAX_ZOOM)
        throw new Error('The OpenFreeMap archive does not contain the required vector tile zoom levels')

      log.info(`Reading ${missing.length} tiles from ${url}`)
      for (const [index, key] of missing.entries()) {
        const [zoom, x, y] = key.split('/').map(Number) as [number, number, number]
        const tile = await archive.getZxy(zoom, x, y, AbortSignal.timeout(30_000))
        if (!tile)
          throw new Error(`The OpenFreeMap planet archive is missing tile ${key}`)

        writeAtomically(join(outRoot, `${key}.pbf`), new Uint8Array(tile.data))
        if ((index + 1) % 50 === 0)
          log.info(`Read ${index + 1} of ${missing.length} tiles`)
      }
    }

    writeAtomically(join(outRoot, 'meta.json'), `${JSON.stringify({ maxzoom: MAX_ZOOM, tiles: wanted.size }, null, 2)}\n`)
    log.success(`${wanted.size} map tiles ready (${missing.length} updated)`)
  },
})
