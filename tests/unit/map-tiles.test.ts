import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { requiredMapTiles } from '../../app/Commands/BuildTiles'

test('the shipped tile collection covers seeded listings beyond the city import bounds', () => {
  const required = requiredMapTiles()
  expect(required.has('12/695/1632')).toBe(true) // Cardoon Farm
  expect(required.has('12/693/1633')).toBe(true) // McGrath Family Farm
  expect([...required].filter(tile => !existsSync(`public/tiles/${tile}.pbf`))).toEqual([])
})
