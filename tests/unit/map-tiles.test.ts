import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseTileCoords, readVectorTile, tileResponse } from '../../app/Actions/Tiles/serve'
import { requiredMapTiles } from '../../app/Commands/BuildTiles'

test('the shipped tile collection covers seeded listings beyond the city import bounds', () => {
  const required = requiredMapTiles()
  expect(required.has('12/695/1632')).toBe(true) // Cardoon Farm
  expect(required.has('12/693/1633')).toBe(true) // McGrath Family Farm
  expect([...required].filter(tile => !existsSync(`public/tiles/${tile}.pbf`))).toEqual([])
})

describe('self-hosted z0-z14 vector tile server', () => {
  test('validates zoom/x/y bounds and strips .pbf suffix', () => {
    expect(parseTileCoords('14', '2800', '6543.pbf')).toEqual({ z: 14, x: 2800, y: 6543 })
    expect(parseTileCoords('0', '0', '0.pbf')).toEqual({ z: 0, x: 0, y: 0 })
    expect(parseTileCoords('15', '0', '0.pbf')).toBeNull()
    expect(parseTileCoords('2', '4', '0.pbf')).toBeNull()
    expect(parseTileCoords('-1', '0', '0.pbf')).toBeNull()
    expect(parseTileCoords('13', '../1400', '3271.pbf')).toBeNull()
  })

  test('serves bundled z13 tiles from static public/tiles without hitting upstream', async () => {
    const tile = await readVectorTile({ z: 13, x: 1400, y: 3271 }, { allowUpstream: false })
    expect(tile).not.toBeNull()
    expect(tile?.source).toBe('static')
    expect(tile?.bytes.byteLength).toBeGreaterThan(1000)

    const res = tileResponse(tile)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/x-protobuf')
    expect(res.headers.get('X-Tipami-Tile-Source')).toBe('static')
  })

  test('fetches z14 tiles from archive once, caches to disk, and serves from cache on repeat', async () => {
    const tempCache = mkdtempSync(join(tmpdir(), 'tipami-tiles-'))
    try {
      const payload = new Uint8Array([0x1A, 0x05, 0x01, 0x02, 0x03])
      let archiveCalls = 0
      const fakeArchive = {
        async getZxy(z: number, x: number, y: number) {
          archiveCalls += 1
          expect([z, x, y]).toEqual([14, 2800, 6543])
          return { data: payload.buffer }
        },
      }

      const first = await readVectorTile(
        { z: 14, x: 2800, y: 6543 },
        { cacheRoot: tempCache, archive: fakeArchive },
      )
      expect(first?.source).toBe('archive')
      expect(archiveCalls).toBe(1)
      expect(new Uint8Array(readFileSync(join(tempCache, '14/2800/6543.pbf')))).toEqual(payload)

      const second = await readVectorTile(
        { z: 14, x: 2800, y: 6543 },
        { cacheRoot: tempCache, archive: fakeArchive },
      )
      expect(second?.source).toBe('cache')
      expect(archiveCalls).toBe(1)
    }
    finally {
      rmSync(tempCache, { recursive: true, force: true })
    }
  })

  test('returns 404 response when a tile is unavailable', () => {
    const res = tileResponse(null)
    expect(res.status).toBe(404)
  })
})
