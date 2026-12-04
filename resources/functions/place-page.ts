import { basemap } from './map'
import { confirmShareAddress } from './csa-address'
import { say } from './i18n'
import { ratingBars } from './place-details'
import { apiGet, money, send } from './session'
import { showToast } from './toast'

/**
 * What a place page does once it is on screen.
 *
 * The signals themselves are declared by the page, not here. stx builds a
 * page's setup by reading the signal declarations it can see in that page's own
 * script: a signal handed back from a factory and destructured into scope is
 * invisible to it, and the page then renders with every binding inert and
 * nothing logged. So the view declares the state and this module is handed it.
 *
 * The handlers live here because there are 280 generated place views and they
 * are committed. Inlining the logic would repeat two hundred lines in each to
 * say the same thing 280 times.
 */
export interface PlaceSignals {
  slug: string
  saved: any
  reviews: any
  stats: any
  canReview: any
  loadingReviews: any
  composer: any
  plans: any
  share: any
  claim: any
}

export function placeHandlers(page: PlaceSignals) {
  const { slug } = page

  /** Update one field of a grouped signal, keeping the rest. */
  function patch(signal: any, field: string, value: unknown): void {
    signal.set({ ...signal(), [field]: value })
  }

  const setComposer = (field: string, value: unknown) => patch(page.composer, field, value)
  function setShare(field: string, value: unknown): void {
    const choice = value as { offersPickup?: boolean, offersDelivery?: boolean } | null
    if (field === 'plan' && choice) {
      const state = page.share()
      if (!state.busy)
        page.share.set({ ...state, plan: choice, fulfilment: choice.offersPickup ? 'pickup' : 'delivery', error: '', unavailable: false })
      return
    }
    patch(page.share, field, value)
  }
  const setClaim = (field: string, value: unknown) => patch(page.claim, field, value)

  async function loadSaved(): Promise<void> {
    const response = await apiGet('/api/saved')

    if (!response.ok)
      return

    const { data } = await response.json()

    page.saved.set(data.some((place: any) => place.slug === slug))
  }

  async function toggleSave(): Promise<void> {
    const response = await send(`/api/businesses/${slug}/save`, { saved: !page.saved() }).catch(() => null)

    if (response?.ok) {
      const nextSaved = Boolean((await response.json()).data.saved)
      page.saved.set(nextSaved)
      showToast(
        nextSaved
          ? say('story.toast_saved', 'Saved to your places')
          : say('story.toast_removed', 'Removed from saved places'),
        nextSaved ? 'success' : 'default',
      )
    }
  }

  async function loadReviews(): Promise<void> {
    const response = await apiGet(`/api/businesses/${slug}/reviews`)

    if (!response.ok) {
      page.loadingReviews.set(false)
      return
    }

    const { data } = await response.json()

    page.reviews.set(data.reviews)
    page.stats.set(data.stats)
    page.canReview.set(data.canReview)
    // An order from here that is waiting to be rated: the composer steps aside
    // for it, since rating the order writes the same review with more in it.
    if (data.ratePath)
      setComposer('ratePath', data.ratePath)
    page.loadingReviews.set(false)
  }

  async function postReview(): Promise<void> {
    const draft = page.composer()

    const response = await send(`/api/businesses/${slug}/reviews`, {
      rating: draft.rating,
      authorName: draft.authorName || 'Guest',
      title: draft.title,
      body: draft.body,
      dishes: draft.dishes,
    })

    if (!response.ok) {
      setComposer('error', (await response.json()).message)
      return
    }

    setComposer('error', '')
    loadReviews()
  }

  async function vote(reviewId: number): Promise<void> {
    const response = await send(`/api/reviews/${reviewId}/helpful`)

    if (response.ok)
      loadReviews()
  }

  async function loadPlans(): Promise<void> {
    const response = await fetch(`/api/csa/${slug}/plans`)

    if (response.ok)
      page.plans.set((await response.json()).data)
  }

  async function joinShare(): Promise<void> {
    const draft = page.share()
    if (draft.busy || !draft.plan?.id)
      return

    page.share.set({ ...draft, busy: true, error: '', unavailable: false })
    try {
      let deliveryAddressToken: string | undefined
      if (draft.fulfilment === 'delivery') {
        const confirmation = await confirmShareAddress(slug, { line: draft.address, city: draft.city, postalCode: draft.postalCode })
        if (!confirmation.token) {
          setShare('error', confirmation.error)
          return
        }
        deliveryAddressToken = confirmation.token
      }
      const response = await send('/api/csa/join', {
        planId: draft.plan.id,
        name: draft.name || 'Guest',
        fulfilment: draft.fulfilment,
        deliveryAddressToken,
      })
      const payload = await response.json()
      if (response.ok && typeof payload.data?.checkoutUrl === 'string') {
        location.assign(payload.data.checkoutUrl)
        return
      }
      if (response.ok)
        setShare('joined', payload.data)
      else
        setShare('error', payload.message)
    }
    catch {
      setShare('unavailable', true)
    }
    finally {
      setShare('busy', false)
    }
  }

  async function sendClaim(): Promise<void> {
    const draft = page.claim()

    const response = await send(`/api/businesses/${slug}/claim`, {
      name: draft.name,
      email: draft.email,
      message: draft.message,
    })

    if (!response.ok) {
      setClaim('error', (await response.json()).message)
      return
    }

    page.claim.set({ ...draft, error: '', sent: true })
  }

  function stars(value: number): string {
    return '★'.repeat(value) + '☆'.repeat(5 - value)
  }

  /**
   * A string in the language the server served.
   *
   * The English text is the second argument rather than a fallback to the key,
   * so a string no holder carries reads as English rather than as its own
   * name. The holder for this partial is in partials/place-body.stx.
   */
  function say(key: string, english: string): string {
    const tipami = (globalThis as any).Tipami

    return tipami && tipami.t ? tipami.t(key, english) : english
  }

  function cadence(value: string): string {
    if (value === 'weekly')
      return say('place.cadence_weekly', 'Every week')

    if (value === 'biweekly')
      return say('place.cadence_biweekly', 'Every other week')

    return say('place.cadence_monthly', 'Once a month')
  }

  /** How many people found a review useful, with the count where the sentence wants it. */
  function helpfulCount(count: number): string {
    return say('review.helpful_count', '{count} found this helpful').replace('{count}', String(count))
  }

  /**
   * A weekday, in the language being served.
   *
   * From `Intl` and the day number the API sends, rather than from a name the
   * API used to build out of an English constant. UTC so the server's zone
   * cannot shift the answer by a day.
   */
  function dayName(dayOfWeek: number): string {
    const locale = (globalThis as any).Tipami?.locale ?? 'en'

    // 2024-01-07 was a Sunday.
    return new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' })
      .format(new Date(Date.UTC(2024, 0, 7 + Number(dayOfWeek))))
  }

  /** How often a box comes, phrased the way the language phrases it. */
  function everyDay(dayOfWeek: number): string {
    return say('place.every_day', '{day}s').replace('{day}', dayName(dayOfWeek))
  }

  /** The line under a chosen share: what it costs, and when it is ready. */
  function boxLine(plan: any): string {
    if (!plan)
      return ''

    return say('place.box_ready_on', '{price} a box, ready on {day}s. Pause it whenever you are away.')
      .replace('{price}', money(Number(plan.priceCents)))
      .replace('{day}', dayName(Number(plan.dayOfWeek)))
  }

  /** What one star in the picker means, for anything not looking at colour. */
  function starLabel(star: number): string {
    return say('review.stars_of_five', '{count} of 5').replace('{count}', String(star))
  }

  /** What a reviewer says they ordered. */
  function dishesLine(dishes: string): string {
    return say('review.dishes_label', 'Ordered: {dishes}').replace('{dishes}', String(dishes))
  }

  /** The rating line beside the reviews heading. */
  function ratingSummary(stats: any): string {
    if (!stats)
      return ''

    return say('place.rating_summary', '{average} average from {count}')
      .replace('{average}', String(stats.average))
      .replace('{count}', String(stats.count))
  }

  /** The line that confirms a share, up to the link into /shares. */
  function joinedLine(date: string): string {
    return say('place.joined_head', 'You are in. First box on {date}. Manage it at').replace('{date}', String(date))
  }

  /** The five-bar rating chart, which one average cannot replace. */
  function barsFrom(stats: any): Array<{ star: number, count: number, percent: number }> {
    return ratingBars(stats)
  }

  function load(): void {
    loadSaved()
    loadReviews()
    loadPlans()
  }

  return {
    setComposer,
    setShare,
    setClaim,
    toggleSave,
    postReview,
    vote,
    joinShare,
    sendClaim,
    stars,
    cadence,
    barsFrom,
    say,
    helpfulCount,
    joinedLine,
    everyDay,
    boxLine,
    ratingSummary,
    dishesLine,
    starLabel,
    load,
  }
}

/**
 * The map.
 *
 * The map library owns its DOM. The route supplies the public coordinates.
 */
export async function placeMap(element: HTMLElement | null, point: any): Promise<void> {
  if (!element || !Number.isFinite(point?.lat))
    return

  const { divIcon, Marker, TsMap, vectorTileLayer } = await import('ts-maps')

  /*
   * Set up like the discover map, because it is the same map.
   *
   * It had the library's defaults - a blue teardrop and its own zoom buttons -
   * next to a page using ours everywhere else, and the tiles at full
   * saturation next to the photographs. One pin, one place, no controls: this
   * map answers "where is it", and a reader who wants to move around it has
   * the whole of /discover for that.
   */
  /*
   * A home kitchen is shown as an area rather than a point, and further out.
   *
   * Its coordinates arrive rounded to about a kilometre (see `mapCoordinates`
   * in place-view.ts), so zoom 15 would render that rounding as a confident
   * pin on one particular house - the wrong house, and stated far more
   * precisely than it is known. Zoom 13 puts the whole rounded square on
   * screen, which is the honest reading of the number.
   */
  const map = new TsMap(element, {
    center: [point.lat, point.lng],
    zoom: point.approximate ? 13 : 15,
    zoomControl: false,
    attributionControl: false,
    fadeAnimation: false,
  })

  basemap(vectorTileLayer, map, element)

  /*
   * A pin rather than the dot the results map uses.
   *
   * There, a dot is right: sixty of them, and the shape only has to say which
   * ones take orders. Here there is one marker and it is the answer to the
   * only question the map is asked, so it gets a shape with a point.
   *
   * Anchored at the tip, not the middle. A pin centred on its coordinate is
   * pointing at a spot half its own height further up the street.
   */
  new Marker([point.lat, point.lng], {
    icon: point.approximate
      /*
       * A soft disc, centred on its coordinate rather than anchored at a tip.
       * A pin points; this is the shape for "somewhere in here", and it is
       * roughly the size of the area the rounding leaves at zoom 13.
       */
      ? divIcon({
          className: 'pin-wrap',
          html: '<span class="pin-area"></span>',
          iconSize: [96, 96],
          iconAnchor: [48, 48],
        })
      : divIcon({
          className: 'pin-wrap',
          html: '<span class="pin-shadow"></span><span class="pin-marker"></span>',
          iconSize: [30, 38],
          iconAnchor: [15, 38],
        }),
  }).addTo(map)
}
