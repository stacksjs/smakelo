import type { Region } from '../Business/regions'
import { db } from '@stacksjs/database/runtime'
import { boundingBox, distanceInMeters } from '../Business/geo'

// Use one bind parameter regardless of the number of places in the region.
export const regionalBusinessCondition = 'b.id IN (SELECT value FROM json_each(?))'

export async function regionalBusinessIds(region: Region): Promise<string> {
  const box = boundingBox(region, region.radiusMeters)
  const places = await db.unsafe(`
    SELECT b.id, b.latitude, b.longitude
    FROM businesses b JOIN markets m ON m.id = b.market_id
    WHERE m.slug = ? AND b.deleted_at IS NULL
      AND b.latitude BETWEEN ? AND ? AND b.longitude BETWEEN ? AND ?
  `, [region.market, box.minLatitude, box.maxLatitude, box.minLongitude, box.maxLongitude]).execute() as unknown as Array<{
    id: number
    latitude: number
    longitude: number
  }>

  return JSON.stringify(places.filter(place => distanceInMeters(region, place) <= region.radiusMeters).map(place => place.id))
}
