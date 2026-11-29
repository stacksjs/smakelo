import { courierTagsFor, storeTagsFor } from '../../app/Actions/Review/rating-tags'
import { tipPath } from '../lib/order-links'
import { apiGet, discard, money, send, upload } from './session'

/**
 * Rating an order, on its own page.
 *
 * One form about three things: the courier, the restaurant, and each dish.
 * The page answers them in any order and sends them once. What it may choose
 * from - which words go with a thumb up, which with two stars - is the same
 * list the server checks against, read from the same file.
 *
 * As with the cart, the signals are declared by the page and passed in. stx
 * builds a page's setup from the declarations it can see in that page's own
 * script, and a signal made in here would be invisible to it.
 */

export interface RateSignals {
  /** The tracking code from the address bar. */
  code: any
  /** 'loading', then 'missing', 'refused', 'ready' or 'done'. */
  phase: any
  /** What the server said, when it refused. */
  notice: any
  /** The order as the rating endpoint describes it. */
  rating: any
  /** What has been chosen so far. See `newRatingForm`. */
  form: any
}

/** The most photographs one rating carries. */
export const MAX_DISH_PHOTOS = 4

/** The form's starting value, declared by the page and by the tests alike. */
export function newRatingForm() {
  return {
    /** '' until a thumb is pressed, then 'up' or 'down'. */
    thumbs: '',
    courierTags: [] as string[],
    stars: 0,
    storeTags: [] as string[],
    body: '',
    /** Item id to 1 or -1. An item nobody pressed is absent. */
    items: {} as Record<number, number>,
    photos: [] as Array<{ id: string | number, url: string }>,
    uploading: false,
    photoError: '',
    saving: false,
    error: '',
  }
}

export function rateHandlers(page: RateSignals) {
  /*
   * The words this module writes, in the language the server served.
   *
   * The English text is the second argument rather than a fallback to the key,
   * so a string no page carries reads as English rather than as its own name.
   */
  function say(key: string, english: string): string {
    const tipami = (globalThis as any).Tipami

    return tipami && tipami.t ? tipami.t(key, english) : english
  }

  function patch(fields: Record<string, unknown>): void {
    page.form.set({ ...page.form(), ...fields })
  }

  function endpoint(suffix: string): string {
    return `/api/orders/track/${encodeURIComponent(page.code())}/${suffix}`
  }

  /** Read what there is to rate. Every failure is said, never left as a blank page. */
  async function load(): Promise<void> {
    if (!page.code()) {
      page.phase.set('missing')
      return
    }

    try {
      const response = await apiGet(endpoint('rating'), 'no-store')
      const payload = await response.json().catch(() => ({}))

      if (!response.ok) {
        page.notice.set(payload.message || say('rating.not_found', 'No order with that code.'))
        page.phase.set('refused')
        return
      }

      page.rating.set(payload.data)
      page.phase.set(payload.data.rated ? 'done' : 'ready')
    }
    catch {
      page.notice.set(say('rating.failed', 'That did not save. Try again.'))
      page.phase.set('refused')
    }
  }

  /* -------------------------------------------------------- the courier -- */

  /** A thumb, pressed again, comes back off. The words under it belong to the thumb, so they go with it. */
  function setThumbs(thumbs: 'up' | 'down'): void {
    patch({ thumbs: page.form().thumbs === thumbs ? '' : thumbs, courierTags: [] })
  }

  function toggled(list: string[], key: string): string[] {
    return list.includes(key) ? list.filter(tag => tag !== key) : [...list, key]
  }

  function tagLabel(key: string): string {
    return say(`rating.tag_${key}`, key.replace(/_/g, ' '))
  }

  function choices(keys: readonly string[], chosen: string[]): Array<{ key: string, label: string, on: boolean }> {
    return keys.map(key => ({ key, label: tagLabel(key), on: chosen.includes(key) }))
  }

  function courierTagChoices(): Array<{ key: string, label: string, on: boolean }> {
    return choices(courierTagsFor(page.form().thumbs), page.form().courierTags)
  }

  function toggleCourierTag(key: string): void {
    if (courierTagsFor(page.form().thumbs).includes(key))
      patch({ courierTags: toggled(page.form().courierTags, key) })
  }

  /* ----------------------------------------------------- the restaurant -- */

  /** Five stars to choose from, each knowing whether it is lit. */
  function starChoices(): Array<{ value: number, on: boolean, checked: boolean, label: string }> {
    const stars = page.form().stars

    return [1, 2, 3, 4, 5].map(value => ({
      value,
      on: value <= stars,
      checked: value === stars,
      label: value === 1 ? say('rating.star_one', '1 star') : say('rating.star_other', '{count} stars').replace('{count}', String(value)),
    }))
  }

  /**
   * Choose a rating.
   *
   * Praise and complaints are different lists, so words picked for five stars
   * do not follow the rating down to two. Within one list they are kept.
   */
  function setStars(stars: number): void {
    const allowed = storeTagsFor(stars)
    patch({ stars, storeTags: page.form().storeTags.filter((tag: string) => allowed.includes(tag)), error: '' })
  }

  function storeTagChoices(): Array<{ key: string, label: string, on: boolean }> {
    return choices(storeTagsFor(page.form().stars), page.form().storeTags)
  }

  function toggleStoreTag(key: string): void {
    if (storeTagsFor(page.form().stars).includes(key))
      patch({ storeTags: toggled(page.form().storeTags, key) })
  }

  function setBody(text: string): void {
    patch({ body: String(text).slice(0, 4000), error: '' })
  }

  /* ---------------------------------------------------------- the dishes -- */

  function itemRating(id: number): number {
    return page.form().items[id] ?? 0
  }

  /** A thumb on a dish, and off again when pressed twice. */
  function setItem(id: number, rating: 1 | -1): void {
    const items = { ...page.form().items }

    if (items[id] === rating)
      delete items[id]
    else
      items[id] = rating

    patch({ items })
  }

  /* ---------------------------------------------------------- the photos -- */

  function photoRoom(): number {
    return Math.max(0, MAX_DISH_PHOTOS - page.form().photos.length)
  }

  /**
   * Add the chosen photographs, one request each.
   *
   * One at a time so a slow connection shows them arriving, and so one that is
   * refused does not take the others with it. More than there is room for are
   * left out, and said so.
   */
  async function addPhotos(files: ArrayLike<File> | null | undefined): Promise<void> {
    const chosen = Array.from(files ?? [])
    if (chosen.length === 0 || page.form().uploading)
      return

    const taken = chosen.slice(0, photoRoom())
    patch({ uploading: true, photoError: taken.length < chosen.length ? say('rating.photos_limit', 'Four photos at most.') : '' })

    for (const file of taken) {
      const form = new FormData()
      form.append('photo', file)
      form.append('kind', 'dish')

      try {
        const response = await upload(endpoint('photos'), form)
        const payload = await response.json().catch(() => ({}))

        if (response.ok && payload.data)
          patch({ photos: [...page.form().photos, { id: payload.data.id, url: payload.data.url }] })
        else
          patch({ photoError: payload.message || say('rating.photos_failed', 'That photo could not be added.') })
      }
      catch {
        patch({ photoError: say('rating.photos_failed', 'That photo could not be added.') })
      }
    }

    patch({ uploading: false })
  }

  /** Take a photograph back off. It leaves the page at once, and the server is told. */
  async function removePhoto(id: string | number): Promise<void> {
    patch({ photos: page.form().photos.filter((photo: { id: string | number }) => photo.id !== id), photoError: '' })
    await discard(endpoint(`photos/${encodeURIComponent(String(id))}`)).catch(() => null)
  }

  /* ---------------------------------------------------------- sending it -- */

  /** Stars are the one thing a rating cannot do without. */
  function canSubmit(): boolean {
    const form = page.form()
    return form.stars >= 1 && !form.saving && !form.uploading
  }

  async function submit(): Promise<void> {
    const form = page.form()

    if (form.saving)
      return
    if (form.stars < 1) {
      patch({ error: say('rating.stars_required', 'Choose one to five stars for the restaurant.') })
      return
    }

    patch({ saving: true, error: '' })

    try {
      const response = await send(endpoint('rating'), {
        stars: form.stars,
        storeTags: form.storeTags,
        body: form.body.trim(),
        courier: form.thumbs ? { thumbs: form.thumbs, tags: form.courierTags } : null,
        items: Object.entries(form.items).map(([id, rating]) => ({ id: Number(id), rating })),
      })
      const payload = await response.json().catch(() => ({}))

      if (!response.ok) {
        patch({ saving: false, error: payload.message || say('rating.failed', 'That did not save. Try again.') })
        return
      }

      page.rating.set(payload.data)
      patch({ saving: false })
      page.phase.set('done')
    }
    catch {
      patch({ saving: false, error: say('rating.failed', 'That did not save. Try again.') })
    }
  }

  /* -------------------------------------------------------------- wording -- */

  function price(cents: number): string {
    return money(cents, page.rating()?.currency)
  }

  /** "Sun, Nov 29 at 12:27 PM", in the restaurant's own time zone and the reader's language. */
  function deliveredLabel(): string {
    const order = page.rating()
    if (!order?.deliveredAt)
      return ''

    /*
     * The day and the time, formatted apart and joined here.
     *
     * Asked for in one go, the join is the runtime's to choose: one browser
     * writes "Nov 29 at 12:27 PM" and another "Nov 29, 12:27 PM", so the same
     * order read differently on two phones and a test of it passed on one
     * machine and failed on the next.
     */
    const locale = globalThis.document?.documentElement?.lang || 'en'
    const at = new Date(order.deliveredAt)
    const day = new Intl.DateTimeFormat(locale, { timeZone: order.timeZone, weekday: 'short', month: 'short', day: 'numeric' }).format(at)
    const time = new Intl.DateTimeFormat(locale, { timeZone: order.timeZone, hour: 'numeric', minute: '2-digit' }).format(at)
    return `${day}, ${time}`
  }

  function courierQuestion(): string {
    return say('rating.courier_question', 'How was your experience with {name}?').replace('{name}', page.rating()?.courier?.name ?? '')
  }

  function storeQuestion(): string {
    return say('rating.store_question', 'How did you like {name}?').replace('{name}', page.rating()?.business?.name ?? '')
  }

  function tipHeading(): string {
    return (page.rating()?.tipCents ?? 0) > 0 ? say('rating.tip_thanks', 'Thanks for tipping') : say('rating.tip_add_title', 'Add a tip')
  }

  function tipLine(): string {
    const cents = page.rating()?.tipCents ?? 0
    return cents > 0
      ? say('rating.tip_given', 'You tipped {amount}.').replace('{amount}', price(cents))
      : say('rating.tip_none', '100% of a tip goes to your courier.')
  }

  function tipButton(): string {
    return (page.rating()?.tipCents ?? 0) > 0 ? say('rating.tip_add_more', 'Add more') : say('rating.tip_add', 'Add')
  }

  function beforeDiscountsLine(): string {
    return say('rating.before_discounts', 'Order total before discounts and promotions: {amount}')
      .replace('{amount}', price(page.rating()?.beforeDiscountsCents ?? 0))
  }

  function thanksLine(): string {
    return say('rating.thanks_body', 'Your rating helps {name} and the next person deciding where to eat.')
      .replace('{name}', page.rating()?.business?.name ?? '')
  }

  function itemLabel(name: string, up: boolean): string {
    return (up ? say('rating.item_up', 'Liked {name}') : say('rating.item_down', 'Did not like {name}')).replace('{name}', name)
  }

  /** The stars that were given, as characters, for the page that shows a rating back. */
  function givenStars(): string {
    const stars = Math.max(0, Math.min(5, Number(page.rating()?.rated?.stars ?? 0)))
    return '★'.repeat(stars) + '☆'.repeat(5 - stars)
  }

  function givenTags(): string[] {
    const rated = page.rating()?.rated
    return rated ? [...(rated.courier?.tags ?? []), ...rated.storeTags].map(tagLabel) : []
  }

  /** Where "add a tip" leads: the tracking page, with its tip sheet open. */
  function tipHref(): string {
    return tipPath(page.code())
  }

  return {
    load,
    setThumbs,
    courierTagChoices,
    toggleCourierTag,
    starChoices,
    setStars,
    storeTagChoices,
    toggleStoreTag,
    setBody,
    itemRating,
    setItem,
    photoRoom,
    addPhotos,
    removePhoto,
    canSubmit,
    submit,
    price,
    deliveredLabel,
    courierQuestion,
    storeQuestion,
    tipHeading,
    tipLine,
    tipButton,
    beforeDiscountsLine,
    thanksLine,
    itemLabel,
    givenStars,
    givenTags,
    tipHref,
    tagLabel,
  }
}
