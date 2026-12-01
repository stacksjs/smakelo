import {
  decodeAvailabilityWindows,
  evaluateCatalogAvailability,
  parseAvailabilityWindows,
} from '@stacksjs/commerce/availability'
import { db } from '@stacksjs/database'

export type {
  AvailabilityClock as MenuClock,
  AvailabilityWindow as MenuWindow,
} from '@stacksjs/commerce/availability'

export {
  decodeAvailabilityWindows as decodeMenuWindows,
  parseAvailabilityWindows as menuWindows,
}

export async function menuAvailability(businessId: number, clock: { dayOfWeek: number, minuteOfDay: number }) {
  const rows = await db.selectFrom('menu_availabilities')
    .where('business_id', '=', businessId)
    .select(['product_id', 'category_id', 'windows'])
    .execute()

  return evaluateCatalogAvailability(
    rows.map(row => ({
      productId: row.product_id,
      categoryId: row.category_id,
      windows: row.windows,
    })),
    clock,
  )
}
