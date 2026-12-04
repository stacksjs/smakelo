import type { OrderTimes } from '../../app/Actions/Order/order-times'
import type { startAndroidDevice } from './android-device'
import { strict as assert } from 'node:assert'
import { createI18n, type Translations } from '@stacksjs/i18n/client'
import de from '../../locales/de.yml'
import en from '../../locales/en.yml'
import nl from '../../locales/nl.yml'
import { orderDayLabel, orderSlotLabel } from '../../resources/lib/order-time'

export const slug = 'zur-schwebenden-laterne'
export const restaurant = 'Zur Schwebenden Laterne'
export const dish = 'Bergische Kartoffelsuppe'
export const street = 'Neumarkt 10'
export const city = 'Wuppertal'
export const confirmation = `${street}, ${city}`

export const acceptanceLocales = ['en', 'de', 'nl'] as const
export type AcceptanceLocale = typeof acceptanceLocales[number]

export function acceptanceCopy(locale: AcceptanceLocale) {
  return createI18n({ locale, messages: { en, de, nl } as Translations })
}

export async function buyerSchedule(origin: string) {
  const response = await fetch(`${origin}/api/businesses/${slug}/order-times`, { signal: AbortSignal.timeout(20_000) })
  assert.equal(response.status, 200)
  const times: OrderTimes = (await response.json()).data
  const cutoff = Date.now() + 24 * 60 * 60_000
  for (const { date, slots } of times.days) {
    const slot = slots.find(time => Date.parse(time) > cutoff)
    if (slot)
      return { date, slot, timeZone: times.timeZone }
  }
  assert.fail('The demo restaurant must have a scheduled slot at least one day away')
}

export async function reviewBuyerCheckout(
  device: Awaited<ReturnType<typeof startAndroidDevice>>,
  fulfilment: 'pickup' | 'delivery',
  { date, slot, timeZone }: Awaited<ReturnType<typeof buyerSchedule>>,
  note?: string,
  locale: AcceptanceLocale = 'en',
) {
  const copy = acceptanceCopy(locale)
  await device.open(`places/${slug}`)
  await device.visible('native-place-scroll')
  await device.visible(restaurant)
  const search = await device.visible('native-menu-search', 'down')
  if (search.text !== dish)
    await device.enterText('native-menu-search', dish)
  await device.visible(dish, 'down')
  await device.press(copy.t('cart.add'), 'down')
  await device.press(copy.t('native.basket.add'), 'down')
  await device.press('native-review-checkout')
  // The demo kitchen sells more than one dish, so the basket offers add-ons first.
  await device.press('native-addons-continue')
  await device.visible('native-checkout-scroll')
  await device.press(copy.t('order.' + fulfilment), 'down')

  if (fulfilment === 'delivery') {
    await device.press(copy.t('native.checkout.other_address'), 'down')
    await device.visible('native-address-street', 'down')
    await device.enterText('native-address-street', street)
    await device.enterText('native-address-city', city)
    await device.press(copy.t('checkout.address_check'), 'down')
    await device.visible(confirmation, 'up')
  }

  await device.press(copy.t('checkout.schedule'), 'down')
  await device.visible(orderDayLabel(slot, timeZone, locale))
  await device.press(`native-schedule-day-${date}`)
  await device.press(`native-schedule-slot-${slot}`, 'down')
  await device.visible(orderSlotLabel(slot, timeZone, locale))
  await device.press('native-schedule-save', 'down')
  if (note) {
    await device.visible('native-order-note', 'down')
    await device.enterText('native-order-note', note)
  }
  await device.press('native-quote-order', 'down')
  await device.visible(copy.t('native.checkout.review_title'), 'up')
}
