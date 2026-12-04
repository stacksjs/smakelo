import { describe, expect, test } from 'bun:test'
import { placeFacts, popularDishIds, ratingBars, reviewComposerState, shownReviews } from '../../resources/functions/place-details'

const plain = { offersDelivery: true, offersPickup: false, offersDineIn: true, ordersOnline: true, acceptsWaitlist: false, hasLoyalty: true, dietaryTags: [] as string[] }

describe('place facts', () => {
  test('says yes or no to what is stored, and nothing about diets on an untagged menu', () => {
    expect(placeFacts(plain)).toEqual([
      { key: 'place_info.fact_delivery', yes: true },
      { key: 'place_info.fact_pickup', yes: false },
      { key: 'place_info.fact_dine_in', yes: true },
      { key: 'place_info.fact_order_online', yes: true },
      { key: 'place_info.fact_waitlist', yes: false },
      { key: 'place_info.fact_loyalty', yes: true },
    ])
  })

  test('a tagged menu answers the dietary questions, vegan counting as vegetarian', () => {
    const facts = placeFacts({ ...plain, dietaryTags: ['Vegan'] })
    expect(facts.slice(-3)).toEqual([
      { key: 'place_info.fact_vegetarian', yes: true },
      { key: 'place_info.fact_vegan', yes: true },
      { key: 'place_info.fact_gluten_free', yes: false },
    ])
  })
})

describe('popular dishes', () => {
  const items = [{ id: 1, favourite: false }, { id: 2, favourite: true }, { id: 3, favourite: false }, { id: 4, favourite: false }]

  test('most ordered first, then favourites, never a dish that is off the menu', () => {
    expect(popularDishIds([3, 99], items)).toEqual([3, 2])
  })

  test('fills from the menu only when asked, and stops at the limit', () => {
    expect(popularDishIds([], items)).toEqual([2])
    expect(popularDishIds([], items, { fill: true, limit: 3 })).toEqual([2, 1, 3])
  })
})

describe('rating chart', () => {
  test('five stars first, each bar against the fullest, nothing without stats', () => {
    expect(ratingBars({ average: 4, count: 6, distribution: [1, 0, 0, 1, 4] })).toEqual([
      { star: 5, count: 4, percent: 100 },
      { star: 4, count: 1, percent: 25 },
      { star: 3, count: 0, percent: 0 },
      { star: 2, count: 0, percent: 0 },
      { star: 1, count: 1, percent: 25 },
    ])
    expect(ratingBars(null)).toEqual([])
  })
})

describe('review composer', () => {
  test('closed where reviews are not taken, one each, and a delivered order is rated instead', () => {
    expect(reviewComposerState({ canReview: false, reviews: [] })).toBe('closed')
    expect(reviewComposerState({ canReview: true, ratePath: '/rate/x', reviews: [{ mine: true }] })).toBe('reviewed')
    expect(reviewComposerState({ canReview: true, ratePath: '/rate/x', reviews: [{ mine: false }] })).toBe('rate_order')
    expect(reviewComposerState({ canReview: true, ratePath: null, reviews: [] })).toBe('compose')
  })
})

describe('shown reviews', () => {
  const reviews = [
    { id: 1, rating: 3, title: 'Fine', body: 'Loud room', helpfulCount: 4 },
    { id: 2, rating: 5, title: 'Great pasta', body: 'Cacio e pepe', helpfulCount: 0 },
    { id: 3, rating: 1, title: 'Cold', body: 'Waited an hour', helpfulCount: 1 },
  ]

  test('keeps the order they came in for newest, and sorts the rest', () => {
    expect(shownReviews(reviews, 'newest', '').map(review => review.id)).toEqual([1, 2, 3])
    expect(shownReviews(reviews, 'highest', '').map(review => review.id)).toEqual([2, 1, 3])
    expect(shownReviews(reviews, 'lowest', '').map(review => review.id)).toEqual([3, 1, 2])
    expect(shownReviews(reviews, 'helpful', '').map(review => review.id)).toEqual([1, 3, 2])
  })

  test('searches title and body without caring about case, and leaves the input alone', () => {
    expect(shownReviews(reviews, 'newest', '  PASTA ').map(review => review.id)).toEqual([2])
    shownReviews(reviews, 'highest', '')
    expect(reviews.map(review => review.id)).toEqual([1, 2, 3])
  })
})
