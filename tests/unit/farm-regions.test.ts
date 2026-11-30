import { beforeEach, describe, expect, test } from 'bun:test'
import { forgetFarmRegions, noteFarmRegion, refreshFarmRegions, regionHasFarms } from '../../app/Actions/Business/farm-regions'
import { factory, refreshDatabase } from '../support/database'

/*
 * "Farms" in the header.
 *
 * The link is the site saying it has farms, on every page. It is only true in
 * a region that has one, so the header asks, and it may not wait on the
 * database to find out. What is checked here is that it says yes only where a
 * farm is listed, says no until it knows, and never needs an answer in the
 * request that asked.
 */

const database = refreshDatabase()

beforeEach(() => forgetFarmRegions())

describe('which regions have a farm', () => {
  test('a region is counted by what is listed inside it', async () => {
    database.seed('businesses', [
      // A grower an hour outside Los Angeles, and a café in Wuppertal.
      factory.business({ slug: 'a-farm', name: 'A Farm', type: 'farm', latitude: 34.28, longitude: -118.88 }),
      factory.business({ slug: 'a-cafe', name: 'A Café', type: 'cafe', latitude: 51.2562, longitude: 7.1508 }),
    ])

    await refreshFarmRegions()

    expect(regionHasFarms('los-angeles')).toBe(true)
    expect(regionHasFarms('wuppertal')).toBe(false)
  })

  test('nothing is claimed before a region has been looked at, and the asking does not wait', async () => {
    database.seed('businesses', [factory.business({ slug: 'a-farm', type: 'farm', latitude: 34.28, longitude: -118.88 })])

    // The first header drawn after a start: no link yet, and no await.
    expect(regionHasFarms('los-angeles')).toBe(false)

    // That call started a count in the background. Once it lands, the next header has the link.
    for (let turn = 0; turn < 50 && !regionHasFarms('los-angeles'); turn++)
      await Bun.sleep(10)
    expect(regionHasFarms('los-angeles')).toBe(true)
  })

  test('a page that just counted a region can say so, and a count goes stale', () => {
    const now = Date.now()
    noteFarmRegion('wuppertal', true, now)
    expect(regionHasFarms('wuppertal', now + 60_000)).toBe(true)

    // The last farm was taken down: the home page finds none and the link goes with it.
    noteFarmRegion('wuppertal', false, now + 120_000)
    expect(regionHasFarms('wuppertal', now + 121_000)).toBe(false)
  })
})
