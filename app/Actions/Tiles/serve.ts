import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'

const ARCHIVE_BUCKET = 'https://btrfs.openfreemap.com'
export const TILE_MAX_ZOOM = 14

export interface TileCoords {
  z: number
  x: number
  y: number
}

export interface TileResponseData {
  bytes: Uint8Array
  gzipped: boolean
  source: 'static' | 'cache' | 'archive'
}

interface TileArchive {
  getZxy: (z: number, x: number, y: number, signal?: AbortSignal) => Promise<{ data: ArrayBuffer } | undefined>
}

let archivePromise: Promise<TileArchive | null> | null = null
const inflight = new Map<string, Promise<TileResponseData | null>>()

export function parseTileCoords(zRaw: unknown, xRaw: unknown, yRaw: unknown): TileCoords | null {
  const zStr = String(zRaw ?? '').trim()
  const xStr = String(xRaw ?? '').trim()
  const yStr = String(yRaw ?? '').trim().replace(/\.pbf$/i, '')

  if (!/^\d+$/.test(zStr) || !/^\d+$/.test(xStr) || !/^\d+$/.test(yStr))
    return null

  const z = Number(zStr)
  const x = Number(xStr)
  const y = Number(yStr)
  if (!Number.isInteger(z) || z < 0 || z > TILE_MAX_ZOOM)
    return null

  const limit = 2 ** z
  if (x < 0 || x >= limit || y < 0 || y >= limit)
    return null

  return { z, x, y }
}

export function isGzipped(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1F && bytes[1] === 0x8B
}

function writeAtomically(file: string, contents: Uint8Array): void {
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

export async function latestPlanetArchiveUrl(): Promise<string> {
  const index = await fetch(`${ARCHIVE_BUCKET}/files.txt`, { signal: AbortSignal.timeout(15_000) })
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

async function openArchive(): Promise<TileArchive | null> {
  if (!archivePromise) {
    archivePromise = (async () => {
      try {
        const { FetchSource, PMTiles, TileType } = await import('pmtiles')
        const url = await latestPlanetArchiveUrl()
        const source = new FetchSource(url, new Headers({ 'User-Agent': 'Tipami map server (https://tipami.org)' }))
        const archive = new PMTiles(source)
        const header = await archive.getHeader()
        if (header.tileType !== TileType.Mvt || header.maxZoom < TILE_MAX_ZOOM)
          return null
        return archive
      }
      catch {
        archivePromise = null
        return null
      }
    })()
  }
  return archivePromise
}

/**
 * Serve a self-hosted vector tile (`0..14`).
 *
 * Checks bundled `public/tiles/` first (z0-z13), then the machine-local
 * `storage/tiles/` disk cache (z14 detail tiles with full building footprints,
 * residential street names, and neighborhood POIs). On a cache miss, reads the
 * exact byte range from OpenFreeMap's public PMTiles archive and persists it
 * atomically into `storage/tiles/` so subsequent loads never leave disk.
 */
export async function readVectorTile(
  coords: TileCoords,
  options?: {
    staticRoot?: string
    cacheRoot?: string
    allowUpstream?: boolean
    archive?: TileArchive | null
  },
): Promise<TileResponseData | null> {
  const staticRoot = options?.staticRoot ?? join(process.cwd(), 'public/tiles')
  const cacheRoot = options?.cacheRoot ?? join(process.cwd(), 'storage/tiles')
  const rel = `${coords.z}/${coords.x}/${coords.y}.pbf`

  const staticPath = join(staticRoot, rel)
  if (existsSync(staticPath)) {
    const bytes = new Uint8Array(readFileSync(staticPath))
    return { bytes, gzipped: isGzipped(bytes), source: 'static' }
  }

  const cachePath = join(cacheRoot, rel)
  if (existsSync(cachePath)) {
    const bytes = new Uint8Array(readFileSync(cachePath))
    return { bytes, gzipped: isGzipped(bytes), source: 'cache' }
  }

  if (options?.allowUpstream === false)
    return null

  const dedupeKey = `${cacheRoot}:${rel}`
  const existing = inflight.get(dedupeKey)
  if (existing)
    return existing

  const task = (async (): Promise<TileResponseData | null> => {
    try {
      const archive = options?.archive !== undefined ? options.archive : await openArchive()
      if (!archive)
        return null
      const tile = await archive.getZxy(coords.z, coords.x, coords.y, AbortSignal.timeout(15_000))
      if (!tile?.data)
        return null
      const bytes = new Uint8Array(tile.data)
      if (bytes.byteLength === 0)
        return null
      try {
        writeAtomically(cachePath, bytes)
      }
      catch {
        // Non-fatal: still serve the fetched tile bytes even on a read-only disk.
      }
      return { bytes, gzipped: isGzipped(bytes), source: 'archive' }
    }
    catch {
      return null
    }
    finally {
      inflight.delete(dedupeKey)
    }
  })()

  inflight.set(dedupeKey, task)
  return task
}

export function tileResponse(tile: TileResponseData | null): Response {
  if (!tile)
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'public, max-age=60' } })

  const headers: Record<string, string> = {
    'Content-Type': 'application/x-protobuf',
    'Cache-Control': 'public, max-age=604800, immutable',
    'X-Tipami-Tile-Source': tile.source,
  }
  if (tile.gzipped)
    headers['Content-Encoding'] = 'gzip'

  return new Response(Buffer.from(tile.bytes), { status: 200, headers })
}
