import type { OrderTimes } from '../../app/Actions/Order/order-times'
import type { startAndroidDevice } from './android-device'
import { strict as assert } from 'node:assert'
import { orderDayLabel, orderSlotLabel } from '../../resources/lib/order-time'

export const slug = 'zur-schwebenden-laterne'
export const restaurant = 'Zur Schwebenden Laterne'
export const dish = 'Bergische Kartoffelsuppe'
export const street = 'Neumarkt 10'
export const city = 'Wuppertal'
export const confirmation = `${street}, ${city}`

export async function buyerSchedule(origin: string) {
  const response = await fetch(`${origin}/api/businesses/${slug}/order-times`, { signal: AbortSignal.timeout(20_000) })
  assert.equal(response.status, 200)
  const times: OrderTimes = (await response.json()).data
  const slot = times.days.flatMap(day => day.slots).find(time => Date.parse(time) > Date.now() + 24 * 60 * 60_000)
  assert(slot, 'The demo restaurant must have a scheduled slot at least one day away')
  return { slot, timeZone: times.timeZone }
}

export async function reviewBuyerCheckout(
  device: Awaited<ReturnType<typeof startAndroidDevice>>,
  fulfilment: 'pickup' | 'delivery',
  { slot, timeZone }: Awaited<ReturnType<typeof buyerSchedule>>,
  note?: string,
) {
  await device.open(`places/${slug}`)
  await device.visible('native-place-scroll')
  await device.visible(restaurant)
  const search = await device.visible('native-menu-search', 'down')
  if (search.text !== dish)
    await device.enterText('native-menu-search', dish)
  await device.visible(dish, 'down')
  await device.press('Add', 'down')
  await device.press('Add to basket', 'down')
  await device.press('native-review-checkout')
  await device.visible('native-checkout-scroll')
  await device.press(fulfilment === 'pickup' ? 'Pickup' : 'Delivery', 'down')

  if (fulfilment === 'delivery') {
    await device.press('Use another address', 'down')
    await device.visible('native-address-street', 'down')
    await device.enterText('native-address-street', street)
    await device.enterText('native-address-city', city)
    await device.press('Confirm address', 'down')
    await device.visible(confirmation, 'up')
  }

  await device.press('Schedule', 'down')
  await device.press(orderDayLabel(slot, timeZone, 'en'), 'down')
  await device.press(orderSlotLabel(slot, timeZone, 'en'), 'down')
  if (note) {
    await device.visible('native-order-note', 'down')
    await device.enterText('native-order-note', note)
  }
  await device.press('native-quote-order', 'down')
  await device.visible('Review your order', 'up')
}
