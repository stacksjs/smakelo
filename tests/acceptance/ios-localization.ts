import type { Database } from 'bun:sqlite'
import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { AcceptanceLocale } from './android-checkout'
import { strict as assert } from 'node:assert'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { nativeMoney } from '../../resources/functions/native-api'
import { orderDayLabel, orderSlotLabel } from '../../resources/lib/order-time'
import { acceptanceCopy, acceptanceLocales, buyerSchedule, dish, restaurant, slug } from './android-checkout'

export async function prepareIosLocalization(database: Database, origin: string, languages: readonly AcceptanceLocale[] = acceptanceLocales) {
  const schedule = await buyerSchedule(origin)
  const dayControl = `native-schedule-day-${schedule.date}`
  const slotControl = `native-schedule-slot-${schedule.slot}`
  const orders: Array<{ locale: string, id: number, code: string, totalCents: number, scheduledFor: string }> = []
  let placementRequests = 0
  const tracked = new Set<number>()
  const inHistory = new Set<number>()
  const steps: SimulatorStep[] = []
  let locale: AcceptanceLocale = 'en'

  for (const language of languages) {
    const current = acceptanceCopy(locale)
    const copy = acceptanceCopy(language)
    if (language !== locale) {
      const option: typeof nativeLanguageOptions[number] | undefined = nativeLanguageOptions.find(entry => entry.code === language)
      assert(option)
      steps.push(
        { command: 'tab', text: current.t('nav.account') },
        { command: 'expectid', text: 'native-account-scroll' },
        { command: 'scrollto', text: `native-language-${language}` },
        { command: 'tapexact', text: option.label },
        { command: 'labelid', id: `native-language-${language}`, text: copy.t('native.account.language_selected', { language: option.label }) },
      )
    }
    locale = language
    const viewBasket = copy.t('native.basket.view', { count: 1 })
    steps.push(
      { command: 'openurl', url: `tipami://places/${slug}` },
      { command: 'expectid', text: 'native-place-scroll', seconds: 40 },
      { command: 'expectexact', text: restaurant, seconds: 30 },
      { command: 'scrollto', text: 'native-menu-search' },
      { command: 'iftext', text: 'Clear text', step: { command: 'tapexact', text: 'Clear text' } },
      { command: 'typeid', id: 'native-menu-search', text: dish },
      { command: 'valueid', id: 'native-menu-search', text: dish },
      { command: 'return' },
      { command: 'expectexact', text: dish, seconds: 25 },
      { command: 'scrollto', text: copy.t('cart.add') },
      { command: 'tapexact', text: copy.t('cart.add') },
      { command: 'labelid', id: 'native-dish-add-cta', text: copy.t('native.basket.add') },
      { command: 'tapid', text: 'native-dish-add-cta' },
      // A failed assertion retains the accessibility tree, including offscreen controls.
      { command: 'expectexact', text: viewBasket, seconds: 10 },
      { command: 'labelid', id: 'native-review-checkout', text: viewBasket },
      { command: 'tapexact', text: viewBasket },
      { command: 'expectid', text: 'native-place-addons', seconds: 15 },
      { command: 'tapexact', text: copy.t('checkout.no_thanks') },
      { command: 'expectid', text: 'native-checkout-scroll', seconds: 35 },
      { command: 'tapexact', text: copy.t('order.pickup') },
      { command: 'scrollto', text: copy.t('checkout.schedule') },
      { command: 'tapexact', text: copy.t('checkout.schedule') },
      { command: 'expectid', text: dayControl },
      { command: 'labelid', id: dayControl, text: orderDayLabel(schedule.slot, schedule.timeZone, language) },
      { command: 'tapid', text: dayControl },
      { command: 'expectid', text: slotControl, seconds: 10 },
      { command: 'scrollto', text: slotControl },
      { command: 'labelid', id: slotControl, text: orderSlotLabel(schedule.slot, schedule.timeZone, language) },
      { command: 'tapid', text: slotControl },
      { command: 'tapid', text: 'native-schedule-save' },
      { command: 'scrollto', text: copy.t('native.checkout.review_total') },
      { command: 'tapexact', text: copy.t('native.checkout.review_total') },
      { command: 'expectexact', text: copy.t('native.checkout.review_title'), seconds: 35 },
      { command: 'scrollto', text: copy.t('order.place_order') },
    )
    if (language === 'en') {
      steps.push(
        { command: 'tapexact', text: copy.t('order.place_order') },
        { command: 'background', seconds: 6 },
        { command: 'expectid', text: 'native-checkout-scroll', seconds: 15 },
        { command: 'scrollto', text: copy.t('order.place_order') },
      )
    }
    steps.push(
      { command: 'tapexact', text: copy.t('order.place_order') },
      { command: 'expectexact', text: copy.t('status.pending'), seconds: 40 },
      { command: 'scrollto', text: 'native-checkout-track-order' },
      { command: 'labelid', id: 'native-checkout-track-order', text: copy.t('tracking.track_order') },
      { command: 'tapid', text: 'native-checkout-track-order' },
      { command: 'expectid', text: 'native-track-scroll', seconds: 40 },
      { command: 'expectexact', text: copy.t('status.pending'), seconds: 30 },
      { command: 'expectexact', text: copy.t('native.tracking.items'), seconds: 30 },
      { command: 'shot', name: `localized-pickup-${language}` },
      { command: 'tab', text: copy.t('nav.orders') },
      { command: 'expectid', text: 'native-orders-scroll', seconds: 35 },
      { command: 'expectexact', text: restaurant, seconds: 30 },
    )
  }
  if (locale !== 'en') {
    steps.push(
      { command: 'tab', text: acceptanceCopy(locale).t('nav.account') },
      { command: 'expectid', text: 'native-account-scroll' },
      { command: 'scrollto', text: 'native-language-en' },
      { command: 'tapexact', text: 'English' },
      { command: 'labelid', id: 'native-language-en', text: acceptanceCopy('en').t('native.account.language_selected', { language: 'English' }) },
    )
  }

  return {
    steps,
    async observe(path: string, method: string, headers: Headers, response: Response) {
      const placing = method === 'POST' && path === '/api/orders'
      if (placing)
        placementRequests++
      if (!response.ok)
        return
      if (placing && response.status === 201) {
        const order = (await response.clone().json()).data
        orders.push({
          locale: headers.get('accept-language') ?? '',
          id: order.orderId,
          code: order.trackingToken,
          totalCents: order.pricing.totalCents,
          scheduledFor: order.scheduledFor,
        })
      }
      if (method === 'GET' && path.startsWith('/api/orders/track/')) {
        const order = orders.find(order => path === '/api/orders/track/' + order.code)
        if (order && headers.get('accept-language') === order.locale) {
          const body = (await response.clone().json()).data
          if (body?.currency === 'eur' && body.timeZone === schedule.timeZone && body.totalCents === order.totalCents)
            tracked.add(order.id)
        }
      }
      if (method === 'GET' && path === '/api/orders/mine') {
        const order = orders.find(order => headers.get('accept-language') === order.locale)
        if (order) {
          const { data } = await response.clone().json()
          if (data.some((row: { id: number, currency: string, scheduledFor: string }) => row.id === order.id
            && row.currency === 'eur' && row.scheduledFor === order.scheduledFor))
            inHistory.add(order.id)
        }
      }
    },
    verify() {
      assert.equal(placementRequests, languages.length, 'Place exactly one request per selected language, including after backgrounding')
      assert.deepEqual(orders.map(order => order.locale), [...languages], 'Place one installed pickup in each selected language')
      for (const order of orders) {
        const stored = database.query<{ currency: string, total_amount: number, scheduled_for: string }, [number]>(
          'SELECT currency, total_amount, scheduled_for FROM orders WHERE id = ?',
        ).get(order.id)
        assert(stored && tracked.has(order.id), 'The app tracked the same receipt it placed')
        assert(inHistory.has(order.id), 'Order history returned the same scheduled receipt in the selected language')
        assert.equal(stored.currency, 'eur')
        assert.equal(stored.total_amount, order.totalCents)
        assert.equal(stored.scheduled_for, schedule.slot)
        assert.equal(order.scheduledFor, schedule.slot)
      }
      return orders.map(({ locale, id, totalCents, scheduledFor }) => ({
        locale, orderId: id, currency: 'eur', timeZone: schedule.timeZone, scheduledFor, total: nativeMoney(totalCents, '€', locale),
      }))
    },
  }
}
