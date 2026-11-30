import { describe, expect, test } from 'bun:test'
import {
  calculatePeakIncentiveCents,
  dropoffNeighborhood,
  estimateOfferTravel,
  predictiveDispatchDelaySeconds,
} from '../../app/Actions/Delivery/predictive-dispatch'
import {
  deliveryCallRelay,
  generateDropoffPin,
  maskPhoneNumber,
} from '../../app/Actions/Delivery/phone-mask'

describe('predictive dispatch and courier pay transparency', () => {
  test('dispatches predictively before kitchen prep finishes', () => {
    expect(predictiveDispatchDelaySeconds(20, 480)).toBe(600)
    expect(predictiveDispatchDelaySeconds(6, 480)).toBe(0)
  })

  test('computes transparent supply-demand peak incentives', () => {
    expect(calculatePeakIncentiveCents(2, 6)).toBe(0)
    expect(calculatePeakIncentiveCents(4, 2)).toBe(300)
    expect(calculatePeakIncentiveCents(3, 0)).toBe(500)
  })

  test('hides street numbers in pre-acceptance dropoff neighborhood summaries', () => {
    expect(dropoffNeighborhood('2400 Main St, Santa Monica, CA 90405')).toBe('Santa Monica, CA 90405')
    expect(dropoffNeighborhood('1234 Ocean Ave')).toBe('Ocean Ave')
  })

  test('estimates travel distance and duration by vehicle profile', () => {
    const bike = estimateOfferTravel(2000, 600, 'bicycle')
    const car = estimateOfferTravel(2000, 600, 'motor_vehicle')
    expect(bike.totalDistanceMeters).toBe(2600)
    expect(bike.estimatedMinutes).toBeGreaterThan(car.estimatedMinutes)
  })
})

describe('delivery phone masking and 4-digit dropoff PINs', () => {
  test('masks raw phone numbers and issues deterministic relay extension', () => {
    expect(maskPhoneNumber('+1 (310) 555-8492')).toBe('***-***-8492')
    const relay = deliveryCallRelay(42, '+1 (310) 555-8492')
    expect(relay.hasContact).toBe(true)
    expect(relay.maskedDisplay).toBe('***-***-8492')
    expect(relay.extension).toMatch(/^\d{4}$/)
    expect(deliveryCallRelay(42, '+1 (310) 555-8492').extension).toBe(relay.extension)
  })

  test('generates deterministic 4-digit dropoff confirmation PINs', () => {
    const pin = generateDropoffPin(99)
    expect(pin).toMatch(/^\d{4}$/)
    expect(generateDropoffPin(99)).toBe(pin)
  })
})
