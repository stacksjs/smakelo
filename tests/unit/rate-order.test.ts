import { beforeEach, describe, expect, test } from 'bun:test'
import { MAX_DISH_PHOTOS, newRatingForm, rateHandlers } from '../../resources/functions/rate-order'
import { rateLink, ratePath, tipPath } from '../../resources/lib/order-links'

/**
 * The rating page's own logic, away from a browser.
 *
 * What the server does with a rating has its own tests. This is the half that
 * decides what the page offers and what it sends: which words go with which
 * answer, that a changed answer does not carry the wrong words with it, that
 * photographs go up one by one and never more than four, and that the request
 * says exactly what was chosen.
 */

/** A signal, as the page hands them over: a getter with a `set`. */
function signal<T>(initial: T): any {
  let value = initial
  const read: any = () => value
  read.set = (next: T) => { value = next }

  return read
}

const ORDER = {
  status: 'DELIVERED',
  orderType: 'DELIVERY',
  currency: 'usd',
  timeZone: 'America/Los_Angeles',
  deliveredAt: '2026-11-29T20:27:00.000Z',
  business: { name: 'Lupes Burritos', slug: 'lupes-burritos', hue: 20, hueEnd: 58, iconClass: 'i-hugeicons-taco-01' },
  courier: { name: 'Pedro Pablo' },
  items: [{ id: 11, name: 'Breakfast Burrito', quantity: 1, photo: '', photoBlur: '', iconClass: 'i-hugeicons-taco-01', rating: 0 }],
  tipCents: 500,
  totalCents: 3892,
  beforeDiscountsCents: 5410,
  rated: null,
}

interface Sent { url: string, method: string, body: any, headers: Record<string, string> }

function build(code = 'abc123') {
  const page = {
    code: signal(code),
    phase: signal('loading'),
    notice: signal(''),
    rating: signal<any>(null),
    form: signal<any>(newRatingForm()),
  }

  return { page, rate: rateHandlers(page) }
}

let sent: Sent[]
let answer: (request: Sent) => Response

beforeEach(() => {
  sent = []
  answer = () => Response.json({ data: ORDER })
  ;(globalThis as any).document = { cookie: 'X-CSRF-Token=csrf-1', documentElement: { lang: 'en' } }
  ;(globalThis as any).localStorage = { getItem: () => 'visitor-1', setItem: () => {}, removeItem: () => {} }
  ;(globalThis as any).fetch = async (url: string, init: RequestInit = {}) => {
    const body = init.body instanceof FormData ? init.body : init.body ? JSON.parse(String(init.body)) : null
    const request = { url, method: init.method ?? 'GET', body, headers: (init.headers ?? {}) as Record<string, string> }
    sent.push(request)
    return answer(request)
  }
})

describe('opening the page', () => {
  test('with no code there is nothing to ask the server', async () => {
    const { page, rate } = build('')

    await rate.load()

    expect(page.phase()).toBe('missing')
    expect(sent).toEqual([])
  })

  test('reads the order as the buyer, and is ready to be answered', async () => {
    const { page, rate } = build()

    await rate.load()

    expect(sent[0]).toMatchObject({ url: '/api/orders/track/abc123/rating', method: 'GET', headers: { 'x-visitor': 'visitor-1' } })
    expect(page.phase()).toBe('ready')
    expect(rate.courierQuestion()).toBe('How was your experience with Pedro Pablo?')
    expect(rate.storeQuestion()).toBe('How did you like Lupes Burritos?')
    expect(rate.deliveredLabel()).toBe('Sun, Nov 29 at 12:27 PM')
    expect(rate.beforeDiscountsLine()).toBe('Order total before discounts and promotions: $54.10')
    expect(rate.tipHeading()).toBe('Thanks for tipping')
    expect(rate.tipLine()).toBe('You tipped $5.00.')
    expect(rate.tipButton()).toBe('Add more')
    expect(rate.tipHref()).toBe('/track?code=abc123&tip=1')
  })

  test('an order already rated shows what was said', async () => {
    const { page, rate } = build()
    answer = () => Response.json({ data: { ...ORDER, rated: { at: null, stars: 4, storeTags: ['fresh'], body: '', courier: { thumbs: 'up', tags: ['careful'] } } } })

    await rate.load()

    expect(page.phase()).toBe('done')
    expect(rate.givenStars()).toBe('★★★★☆')
    expect(rate.givenTags()).toEqual(['careful', 'fresh'])
    expect(rate.thanksLine()).toBe('Your rating helps Lupes Burritos and the next person deciding where to eat.')
  })

  test('a refusal is said in the server\'s words', async () => {
    const { page, rate } = build()
    answer = () => Response.json({ message: 'Only the person who placed this order can rate it.' }, { status: 403 })

    await rate.load()

    expect(page.phase()).toBe('refused')
    expect(page.notice()).toBe('Only the person who placed this order can rate it.')
  })
})

describe('answering', () => {
  test('a thumb brings its own words, and takes them with it when it changes', () => {
    const { page, rate } = build()

    expect(rate.courierTagChoices()).toEqual([])

    rate.setThumbs('up')
    expect(rate.courierTagChoices().map(tag => tag.key)).toEqual(['efficient', 'friendly', 'easy_handoff', 'communication', 'careful'])

    rate.toggleCourierTag('careful')
    rate.toggleCourierTag('late')
    expect(page.form().courierTags).toEqual(['careful'])
    expect(rate.courierTagChoices().find(tag => tag.key === 'careful')!.on).toBe(true)

    rate.setThumbs('down')
    expect(page.form()).toMatchObject({ thumbs: 'down', courierTags: [] })
    expect(rate.courierTagChoices().map(tag => tag.key)).toContain('late')

    // Pressed again, a thumb comes back off.
    rate.setThumbs('down')
    expect(page.form().thumbs).toBe('')
  })

  test('stars light up to the one chosen, and praise does not follow a rating down', () => {
    const { page, rate } = build()

    rate.setStars(5)
    expect(rate.starChoices().map(star => [star.on, star.checked])).toEqual([[true, false], [true, false], [true, false], [true, false], [true, true]])
    expect(rate.starChoices().map(star => star.label)).toEqual(['1 star', '2 stars', '3 stars', '4 stars', '5 stars'])

    rate.toggleStoreTag('fresh')
    rate.toggleStoreTag('cold')
    expect(page.form().storeTags).toEqual(['fresh'])

    // Four stars is still praise: the word stays.
    rate.setStars(4)
    expect(page.form().storeTags).toEqual(['fresh'])

    rate.setStars(2)
    expect(page.form().storeTags).toEqual([])
    expect(rate.storeTagChoices().map(tag => tag.key)).toContain('cold')

    rate.toggleStoreTag('cold')
    rate.toggleStoreTag('cold')
    expect(page.form().storeTags).toEqual([])
  })

  test('a dish takes a thumb, changes its mind, and takes it back', () => {
    const { page, rate } = build()

    rate.setItem(11, 1)
    expect(rate.itemRating(11)).toBe(1)

    rate.setItem(11, -1)
    expect(rate.itemRating(11)).toBe(-1)

    rate.setItem(11, -1)
    expect(rate.itemRating(11)).toBe(0)
    expect(page.form().items).toEqual({})
    expect(rate.itemLabel('Breakfast Burrito', true)).toBe('Liked Breakfast Burrito')
  })
})

describe('photographs of the dish', () => {
  const picture = (name: string) => new File(['x'], name, { type: 'image/jpeg' })

  test('go up one request each, as the buyer, and never more than four', async () => {
    const { page, rate } = build()
    let next = 0
    answer = () => Response.json({ data: { id: ++next, url: `/photos/${next}.jpg`, kind: 'dish' } }, { status: 201 })

    await rate.addPhotos([1, 2, 3, 4, 5, 6].map(index => picture(`dish-${index}.jpg`)))

    expect(sent.length).toBe(MAX_DISH_PHOTOS)
    expect(sent[0]).toMatchObject({ url: '/api/orders/track/abc123/photos', method: 'POST', headers: { 'x-visitor': 'visitor-1', 'x-csrf-token': 'csrf-1' } })
    // Multipart: the browser writes the boundary, so the header is left to it.
    expect(sent[0]!.headers['Content-Type']).toBeUndefined()
    expect(sent[0]!.body.get('kind')).toBe('dish')
    expect((sent[0]!.body.get('photo') as File).name).toBe('dish-1.jpg')
    expect(page.form().photos).toEqual([1, 2, 3, 4].map(id => ({ id, url: `/photos/${id}.jpg` })))
    expect(page.form()).toMatchObject({ uploading: false, photoError: 'Four photos at most.' })
    expect(rate.photoRoom()).toBe(0)

    await rate.addPhotos([picture('one-more.jpg')])
    expect(sent.length).toBe(MAX_DISH_PHOTOS)
  })

  test('one that is refused says why and does not take the others with it', async () => {
    const { page, rate } = build()
    answer = request => (request.body.get('photo') as File).name === 'huge.jpg'
      ? Response.json({ message: 'That photo is too large.' }, { status: 413 })
      : Response.json({ data: { id: 'p1', url: '/photos/p1.jpg', kind: 'dish' } }, { status: 201 })

    await rate.addPhotos([picture('huge.jpg'), picture('fine.jpg')])

    expect(page.form().photos).toEqual([{ id: 'p1', url: '/photos/p1.jpg' }])
    expect(page.form().photoError).toBe('That photo is too large.')
  })

  test('one taken back leaves the page at once and the server is told', async () => {
    const { page, rate } = build()
    page.form.set({ ...newRatingForm(), photos: [{ id: 'p1', url: '/a.jpg' }, { id: 'p2', url: '/b.jpg' }] })
    answer = () => new Response(null, { status: 204 })

    await rate.removePhoto('p1')

    expect(page.form().photos).toEqual([{ id: 'p2', url: '/b.jpg' }])
    expect(sent[0]).toMatchObject({ url: '/api/orders/track/abc123/photos/p1', method: 'DELETE', headers: { 'x-csrf-token': 'csrf-1' } })
  })
})

describe('sending it', () => {
  test('needs stars, and says so without asking the server', async () => {
    const { page, rate } = build()

    rate.setThumbs('up')
    expect(rate.canSubmit()).toBe(false)
    await rate.submit()

    expect(sent).toEqual([])
    expect(page.form().error).toBe('Choose one to five stars for the restaurant.')
  })

  test('says exactly what was chosen, and then shows it back', async () => {
    const { page, rate } = build()
    const rated = { ...ORDER, rated: { at: null, stars: 5, storeTags: ['fresh'], body: 'Worth it.', courier: { thumbs: 'up', tags: ['careful'] } } }
    answer = () => Response.json({ data: rated }, { status: 201 })

    rate.setThumbs('up')
    rate.toggleCourierTag('careful')
    rate.setStars(5)
    rate.toggleStoreTag('fresh')
    rate.setBody('  The mole was worth every minute of the wait.  ')
    rate.setItem(11, 1)
    expect(rate.canSubmit()).toBe(true)
    await rate.submit()

    expect(sent[0]).toMatchObject({
      url: '/api/orders/track/abc123/rating',
      method: 'POST',
      body: {
        stars: 5,
        storeTags: ['fresh'],
        body: 'The mole was worth every minute of the wait.',
        courier: { thumbs: 'up', tags: ['careful'] },
        items: [{ id: 11, rating: 1 }],
      },
    })
    expect(page.phase()).toBe('done')
    expect(page.rating()).toEqual(rated)
    expect(page.form().saving).toBe(false)
  })

  test('with no thumb, says nothing about a courier', async () => {
    const { rate } = build()
    answer = () => Response.json({ data: ORDER }, { status: 201 })

    rate.setStars(3)
    await rate.submit()

    expect(sent[0]!.body).toMatchObject({ stars: 3, courier: null, items: [] })
  })

  test('a refusal keeps the answers and shows the reason', async () => {
    const { page, rate } = build()
    answer = () => Response.json({ message: 'This order has already been rated.' }, { status: 409 })

    rate.setStars(4)
    await rate.submit()

    expect(page.phase()).toBe('loading')
    expect(page.form()).toMatchObject({ stars: 4, saving: false, error: 'This order has already been rated.' })
  })

  test('a second press while it is sending does not send twice', async () => {
    const { rate } = build()
    let release: (response: Response) => void = () => {}
    ;(globalThis as any).fetch = (url: string, init: RequestInit = {}) => {
      sent.push({ url, method: init.method ?? 'GET', body: null, headers: {} })
      return new Promise<Response>((resolve) => { release = resolve })
    }

    rate.setStars(5)
    const first = rate.submit()
    await Bun.sleep(0)
    await rate.submit()
    release(Response.json({ data: ORDER }, { status: 201 }))
    await first

    expect(sent.length).toBe(1)
  })
})

describe('links to an order\'s pages', () => {
  test('are the same order whether a page or the phone app opens them', () => {
    expect(ratePath('a b/c')).toBe('/rate?code=a%20b%2Fc')
    expect(rateLink('abc123')).toBe('tipami://rate?code=abc123')
    expect(tipPath('abc123')).toBe('/track?code=abc123&tip=1')
  })
})
