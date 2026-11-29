import { describe, expect, test } from 'bun:test'
import { arrivalWindow } from '../../app/Actions/Order/arrival-window'

const now = new Date('2026-11-29T19:00:00Z')
const base = { orderType: 'DELIVERY', placedAt: '2026-11-29 18:50:00', estimatedMinutes: 40, scheduledFor: null, etaAt: null, now }

describe('when an order arrives', () => {
  test('starts as the first estimate, opened by how little it knows', () => {
    // Placed at 18:50 UTC (SQLite leaves the zone off), 40 minutes out.
    expect(arrivalWindow(base)).toEqual({ earliest: '2026-11-29T19:30:00.000Z', latest: '2026-11-29T19:40:00.000Z' })
  })

  test('a longer estimate has a wider window, up to half an hour', () => {
    const far = arrivalWindow({ ...base, estimatedMinutes: 76 })!
    const veryFar = arrivalWindow({ ...base, estimatedMinutes: 300 })!

    expect(Date.parse(far.latest) - Date.parse(far.earliest)).toBe(19 * 60_000)
    expect(Date.parse(veryFar.latest) - Date.parse(veryFar.earliest)).toBe(30 * 60_000)
  })

  test('follows the time the buyer chose', () => {
    expect(arrivalWindow({ ...base, scheduledFor: '2026-11-29T20:30:00.000Z' }))
      .toEqual({ earliest: '2026-11-29T20:30:00.000Z', latest: '2026-11-29T21:00:00.000Z' })
  })

  test('narrows to the courier once one is riding', () => {
    expect(arrivalWindow({ ...base, scheduledFor: '2026-11-29T20:30:00.000Z', etaAt: '2026-11-29T19:20:00.000Z' }))
      .toEqual({ earliest: '2026-11-29T19:17:00.000Z', latest: '2026-11-29T19:27:00.000Z' })
  })

  test('never ends in the past: a late order is still a window', () => {
    const late = arrivalWindow({ ...base, now: new Date('2026-11-29T19:55:00Z') })!

    expect(late.latest).toBe('2026-11-29T19:56:00.000Z')
    expect(Date.parse(late.latest) - Date.parse(late.earliest)).toBe(10 * 60_000)
  })

  test('has nothing to say about a table order, or an order with no estimate', () => {
    expect(arrivalWindow({ ...base, orderType: 'DINE_IN' })).toBe(null)
    expect(arrivalWindow({ ...base, estimatedMinutes: 0 })).toBe(null)
    expect(arrivalWindow({ ...base, placedAt: null })).toBe(null)
  })
})
