import { describe, expect, test } from 'bun:test'
import { checkoutExtraFields, NO_CHECKOUT_EXTRAS, tipForPercent } from '../../resources/lib/native-checkout'

const all = { ...NO_CHECKOUT_EXTRAS, tipCents: 300, storeTip: true, promoCode: ' save10 ', giftMessage: ' Enjoy ', giftRecipient: ' Sam ', dropoffOption: 'hand' as const, deliveryInstructions: ' Gate 4 ', contactPhone: ' 555 ', priority: true }

describe('native checkout extras', () => {
  test('a delivery wanted now sends everything, tidied', () => {
    expect(checkoutExtraFields('delivery', false, all, 200)).toEqual({
      promoCode: 'SAVE10', giftMessage: 'Enjoy', storeTipCents: 200, tipCents: 300,
      dropoffOption: 'hand', deliveryInstructions: 'Gate 4', contactPhone: '555', giftRecipient: 'Sam', deliverySpeed: 'priority',
    })
  })

  test('a scheduled delivery is never priority', () => {
    expect(checkoutExtraFields('delivery', true, all, 200).deliverySpeed).toBe('standard')
  })

  test('pickup sends no courier tip or drop-off, and a table bill no kitchen tip', () => {
    expect(checkoutExtraFields('pickup', false, all, 200)).toEqual({ promoCode: 'SAVE10', giftMessage: 'Enjoy', storeTipCents: 200, tipCents: 0 })
    expect(checkoutExtraFields('dine_in', false, all, 200).storeTipCents).toBe(0)
  })

  test('a tip is a share of the food, rounded to the cent', () => {
    expect(tipForPercent(2000, 15)).toBe(300)
    expect(tipForPercent(1999, 15)).toBe(300)
    expect(tipForPercent(-5, 15)).toBe(0)
  })
})
