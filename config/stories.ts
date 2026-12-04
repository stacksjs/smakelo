import type { BrowserStoryContext } from '@stacksjs/docs/story-drivers'
import type { Story, StoryScene } from '@stacksjs/docs/stories'
import { defineStory, defineStoryConfig } from '@stacksjs/docs/stories'
import { browserStory } from '@stacksjs/docs/story-drivers'
import { settle, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../app/Actions/Account/surfaces'

/**
 * The user stories, as a browser walks them.
 *
 * One story per kind of person this site has: somebody who is not signed in,
 * a customer, a restaurant, somebody with two restaurants, a farm, a courier,
 * and operations, with the German side of each where there is one. Every
 * story starts as a new visitor, signs in through the form the way that
 * person would, and reaches each screen by the link the account page offers
 * for it, so a screen nobody can navigate to is a failed scene and not a
 * missing picture.
 *
 * `buddy docs:stories` records them: a film and a picture of every scene,
 * written to `docs/stories/` with the media under `docs/public/stories/`. It
 * is a check as much as a camera. A scene that cannot be performed fails the
 * run, and so does a console error or a failed request on any page it walks.
 * `buddy docs:stories --check` then verifies, without a browser, that what is
 * committed is what this file last recorded.
 *
 * Needs the site running (`buddy dev`) on seeded data (`buddy seed:demo`).
 * `STORY_BASE_URL` says where, when it is not the default port.
 */

const baseUrl = process.env.STORY_BASE_URL ?? `http://localhost:${process.env.PORT ?? 3000}`

const DESKTOP = { width: 1280, height: 800 }
const PHONE = { width: 390, height: 844 }
const dishAddToCart = '[data-testid="dish-add-to-cart-cta"]'

type View = BrowserStoryContext
type Scene = StoryScene<View>

/** The page has finished arriving: nothing in flight, nothing still drawing. */
async function arrived(view: View): Promise<void> {
  await settle(view.cdp, { quietMs: 400, timeoutMs: 20_000 })
  // Lists that wait on a request are drawn as placeholders until it answers.
  await until(view, `![...document.querySelectorAll('main .skeleton')].some(row => row.offsetParent !== null)`, 'the placeholders to be replaced')
}

/** Wait for something about the page to be true. */
async function until(view: View, expression: string, label: string): Promise<void> {
  await waitFor(() => view.cdp.evaluate<boolean>(`Boolean(${expression})`), 20_000, { label })
}

async function open(view: View, path: string): Promise<void> {
  await view.goto(path)
  await arrived(view)
}

/**
 * The sign-in route allows five attempts a minute, and every story but the
 * first signs in once. Spaced out here so recording them all in a row is a
 * well-behaved client and not a burst the limiter is right to refuse.
 */
let lastSignIn = 0

async function signIn(view: View, email: string, name: string, prefix: string): Promise<void> {
  const wait = lastSignIn + 13_000 - Date.now()

  if (wait > 0)
    await Bun.sleep(wait)

  lastSignIn = Date.now()

  await open(view, `${prefix}/account`)
  await view.type('input[type=email]', email)
  await view.type('input[type=password]', DEMO_PASSWORD)
  await view.click('main form button[type=submit]')
  await view.expectText('main h1', name)
  // The header greets them by first name once the account has loaded.
  await view.expectText('#account-link', name.split(' ')[0] as string)
  await arrived(view)
}

/**
 * Follow one of the links the account page offers.
 *
 * Within `main`, because the recorder clicks only a target that is the one
 * match on the page, and the footer links to several of the same screens.
 */
async function follow(view: View, hrefStartsWith: string, prefix: string): Promise<void> {
  await open(view, `${prefix}/account`)
  await view.click(`main a[href^="${hrefStartsWith}"]`)
  await until(view, `location.pathname.includes(${JSON.stringify(hrefStartsWith.split('?')[0])})`, `${hrefStartsWith} to open`)
  await arrived(view)
}

async function followAsGuest(view: View, path: '/orders' | '/saved'): Promise<void> {
  await view.click(`footer a[href="/account?next=${encodeURIComponent(path)}"]`)
  await until(view, `location.pathname === '/account'`, 'the sign-in page to open')
  await view.click(`main a[href="${path}"]`)
  await until(view, `location.pathname === ${JSON.stringify(path)}`, 'the page to open without signing in')
  await arrived(view)
}

/** An order that is on its way, to follow: the newest one out for delivery. */
async function trackPath(): Promise<string> {
  const { db } = await import('@stacksjs/database')
  const order = await db.selectFrom('orders')
    .where('order_type', '=', 'DELIVERY')
    .where('status', '=', 'SHIPPED')
    .where('tracking_token', 'is not', null)
    .orderBy('id', 'desc')
    .select(['tracking_token'])
    .executeTakeFirst() as { tracking_token: string } | undefined

  if (!order)
    throw new Error('No seeded order is out for delivery. Run `buddy seed:demo --fresh` first.')

  return `/track?code=${encodeURIComponent(String(order.tracking_token))}`
}

function scene(id: string, title: string, description: string, run: (view: View) => Promise<void>): Scene {
  return { id, title, description, run }
}

function story(id: string, title: string, description: string, viewport: { width: number, height: number }, scenes: Scene[]): Story<View> {
  return defineStory({
    id,
    title,
    description,
    driver: browserStory({ baseUrl, viewport, cursor: { color: '#b3391f', size: 18, moveMs: 350, clickMs: 300 } }),
    scenes,
  })
}

const guest = story(
  'guest',
  'Finding a place and ordering, without an account',
  'Somebody who has just arrived. Everything works from the browser alone: looking around, filling a cart. An account is offered, never required.',
  DESKTOP,
  [
    scene('home', 'Home', 'Search, the categories, places that take orders, and what is open right now.', view => open(view, '/')),
    scene('dine-out-map', 'Dine out on the map', 'The home page opens the live map with the current market and dine-in filter selected.', async (view) => {
      await view.click('[data-testid="dine-out-discovery"] a[href="/discover?region=los-angeles&fulfilment=dinein&map=1"]')
      await until(view, `location.pathname === '/discover' && new URLSearchParams(location.search).get('fulfilment') === 'dinein' && document.querySelector('#discover-map-panel:not([hidden]) canvas')`, 'the dine-in map to open')
      await arrived(view)
    }),
    scene('discover', 'Discover', 'Every listing in the market, with filters for what it is, when it is open and whether it takes orders.', view => open(view, '/discover')),
    scene('discover-map', 'Discover, on the map', 'The same results on a map that can be searched as it moves.', async (view) => {
      await view.click('button[aria-controls="discover-map-panel"]')
      await until(view, `new URLSearchParams(location.search).get('map') === '1' && document.querySelector('#discover-map-panel:not([hidden]) canvas')`, 'the map to draw with its shareable URL')
      await arrived(view)
    }),
    scene('pickup-map', 'Pickup near you', 'Pickup shows the places in the market that offer collection and locates them on the map.', async (view) => {
      await open(view, '/discover?region=los-angeles&fulfilment=pickup&map=1')
      await view.expectText('[data-testid="pickup-spots-sheet"] h2', 'Pickup spots near you')
      await until(view, `document.querySelector('[data-testid="pickup-spots-sheet"] a[href^="/places/"]') && document.querySelector('#discover-map-panel:not([hidden]) canvas')`, 'the pickup places and map to load')
      await until(view, `!document.querySelector('[data-testid="pickup-spots-sheet"] :is(.pickup-promo-banner, .cashback-ribbon)')`, 'pickup listings without unverified discounts')
    }),
    scene('place', 'A place that takes orders', 'The menu, hours, how to get it, and what people said.', view => open(view, '/places/nonna-pia')),
    scene('dish', 'Choosing a dish', 'A dish with choices opens them first: the portion, what to add, a note for the kitchen.', async (view) => {
      await view.click('#menu button[aria-label$="Cacio e Pepe"]')
      await until(view, `document.querySelector(${JSON.stringify(dishAddToCart)})?.offsetParent`, 'the dish to open')
      await arrived(view)
    }),
    scene('cart', 'The cart', 'What has been added, how it arrives, and what it will cost before anything is charged.', async (view) => {
      await view.click(dishAddToCart)
      await until(view, `!document.querySelector(${JSON.stringify(dishAddToCart)})?.offsetParent`, 'the dish to close')
      await arrived(view)
      await view.click('#menu button.storefront-cta')
      await view.expectText('[data-checkout-step="cart"]', 'Cacio e Pepe')
      await arrived(view)
    }),
    scene('farm', 'A farm', 'A farm sells a share of the season as well as single items.', view => open(view, '/places/cardoon-farm')),
    scene('home-kitchens', 'Home kitchens', 'What cooking from home for neighbours involves, and what the law asks.', view => open(view, '/home-kitchens')),
    scene('saved', 'Saved, empty', 'Saved places belong to this browser until an account carries them elsewhere.', view => followAsGuest(view, '/saved')),
    scene('orders', 'Orders, empty', 'A guest\'s orders are kept in this browser.', view => followAsGuest(view, '/orders')),
    scene('shares', 'Shares, empty', 'Farm shares somebody has taken would be listed here.', view => open(view, '/shares')),
    scene('track', 'Following an order', 'The link an order is followed by. Whoever has it can watch the order, signed in or not.', async (view) => {
      await open(view, await trackPath())
      await until(view, `document.querySelector('main canvas')`, 'the map to draw')
      await arrived(view)
    }),
    scene('partner', 'For businesses', 'What a business gets, and how it joins.', view => open(view, '/partner')),
    scene('sign-in', 'Sign in', 'One page for signing in and for making an account.', view => open(view, '/account')),
    scene('create-account', 'Create an account', 'The same page with one more field.', async (view) => {
      await view.click('main button.storefront-link')
      await until(view, `document.querySelector('input[autocomplete=name]')`, 'the name field')
    }),
    scene('terms', 'Terms of service', 'The terms.', view => open(view, '/terms')),
    scene('privacy', 'Privacy policy', 'What is stored, and why.', view => open(view, '/privacy')),
  ],
)

const customer = story(
  'customer',
  'A customer with an account',
  'Alex Rivera. Signing in carries the saved places, orders, reviews and shares of this browser onto the account, so they are there on the next device.',
  DESKTOP,
  [
    scene('account', 'Your account', 'What the account holds, your public profile, and the way out.', async (view) => {
      await signIn(view, 'customer@tipami.test', 'Alex Rivera', '')
      await until(view, `[...document.querySelectorAll('main a[href^="/people/"]')].some(link => link.textContent?.includes('View your public profile') && link.getClientRects().length > 0)`, 'the public profile link to appear')
    }),
    scene('save', 'Saving a place', 'One click on a place page.', async (view) => {
      await open(view, '/places/nonna-pia')
      const saveButton = 'button[data-testid="place-save"]'
      const pressed = `${saveButton}[aria-pressed="true"]`
      // Recording twice must not un-save it: only save when it is not saved.
      const saved = await view.cdp.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(pressed)}))`)

      if (!saved)
        await view.click(`${saveButton}[aria-pressed="false"]`)

      await until(view, `document.querySelector(${JSON.stringify(pressed)})`, 'the place to be saved')
      await arrived(view)
    }),
    scene('saved', 'Saved', 'The place saved a moment ago, on the account.', async (view) => {
      await open(view, '/saved')
      await view.expectText('main', 'Nonna Pia')
    }),
    scene('orders', 'Your orders', 'Orders from the account, with a link to follow any that are still on their way.', view => open(view, '/orders')),
    scene('shares', 'Your shares', 'Farm shares, which can be paused when away.', view => open(view, '/shares')),
  ],
)

function restaurant(id: string, email: string, person: string, slug: string, place: string, prefix = ''): Story<View> {
  return story(
    id,
    prefix ? `${place}: a restaurant, in German` : `${place}: running a restaurant`,
    prefix
      ? `${person}. The same screens a restaurant has, served in German to a German operator.`
      : `${person}. The screens a restaurant has: the orders board, the menu and hours, the table codes, and what it has earned.`,
    DESKTOP,
    [
      scene('account', 'The account page', 'Under "What you run", one link per screen this account opens.', view => signIn(view, email, person, prefix)),
      scene('kitchen', 'Orders board', 'What is cooking now, oldest first, and the reviews still waiting for a reply.', view => follow(view, `/kitchen?business=${slug}`, prefix)),
      scene('manage', 'Menu and hours', 'Prices, what is on the menu today, opening hours, how orders arrive, and the dining tabs.', view => follow(view, `/manage?business=${slug}`, prefix)),
      scene('menu-options', 'Menu options', 'The choices a dish is ordered with: portions, extras, what can be left out.', async (view) => {
        // Every dish has this link; the first one is the one to follow.
        const first = await view.cdp.evaluate<string>(`document.querySelector('main a[href^="/menu-options"]').getAttribute('href')`)
        await view.click(`main a[href="${first}"]`)
        await until(view, `location.pathname.includes('/menu-options')`, 'menu options to open')
        await arrived(view)
      }),
      scene('codes', 'Table codes', 'One code per table. Scanning it opens the menu and starts a tab for that table.', view => follow(view, `/codes/${slug}`, prefix)),
      scene('earnings', 'Earnings', 'What the business has earned, what has been paid out, and every row behind the totals.', view => follow(view, '/earnings', prefix)),
    ],
  )
}

const twoRestaurants = story(
  'two-restaurants',
  'Two restaurants under one account',
  'Dora Ellis, who runs Marisol Cocina and The Salted Anchor. The case an operator screen gets wrong when it assumes a person has exactly one business.',
  DESKTOP,
  [
    scene('account', 'The account page', 'Two groups of links, one per restaurant.', view => signIn(view, 'tworooms@tipami.test', 'Dora Ellis', '')),
    scene('choose', 'Which place?', 'Opened without naming one, the manage screen offers both.', async (view) => {
      await open(view, '/manage')
      await view.expectText('main', 'The Salted Anchor')
    }),
    scene('kitchen-marisol', 'Orders board, Marisol Cocina', 'The Oaxacan kitchen on Main.', view => follow(view, '/kitchen?business=marisol-cocina', '')),
    scene('kitchen-anchor', 'Orders board, The Salted Anchor', 'The raw bar on Broadway, from the same account.', view => follow(view, '/kitchen?business=the-salted-anchor', '')),
    scene('manage-anchor', 'Menu and hours, The Salted Anchor', 'Each place has its own menu, hours and tabs.', view => follow(view, '/manage?business=the-salted-anchor', '')),
  ],
)

function farm(id: string, email: string, person: string, slug: string, place: string, prefix = ''): Story<View> {
  return story(
    id,
    prefix ? `${place}: a farm, in German` : `${place}: running a farm`,
    prefix
      ? `${person}. A German farm, with the season, the plans and the members in German.`
      : `${person}. Everything a restaurant has except tables, plus the season: the plans, who has a share, and the boxes to pack.`,
    DESKTOP,
    [
      scene('account', 'The account page', 'A farm is offered orders, the menu and earnings. It has no tables, so no table codes.', async (view) => {
        await signIn(view, email, person, prefix)
        // The link used to be offered, and led to a page that does not exist
        // for a farm.
        await until(view, `document.querySelector('a[href^="/kitchen"]') && !document.querySelector('a[href^="/codes/"]')`, 'a farm\'s links, without table codes')
      }),
      scene('kitchen', 'Orders and boxes', 'Orders to prepare, and the boxes going out.', view => follow(view, `/kitchen?business=${slug}`, prefix)),
      scene('manage', 'Menu, hours and the season', 'Below the menu and hours: the season, the plans, and everybody who has a share.', view => follow(view, `/manage?business=${slug}`, prefix)),
      scene('earnings', 'Earnings', 'What the farm has earned from orders and from shares.', view => follow(view, '/earnings', prefix)),
    ],
  )
}

const homeKitchen = story(
  'home-kitchen',
  "Amma's Table: running a home kitchen",
  'Priya Sundaram. Privacy-first neighborhood home kitchen with cooking days, prep lead time, and delivery radius controls, with no dining room tables.',
  DESKTOP,
  [
    scene('account', 'The account page', 'A home kitchen is offered orders, menu management, and earnings without table codes.', async (view) => {
      await signIn(view, 'amma@tipami.test', 'Priya Sundaram', '')
      await until(view, `document.querySelector('a[href^="/kitchen"]') && !document.querySelector('a[href^="/codes/"]')`, 'a home kitchen\'s links, without table codes')
    }),
    scene('kitchen', 'Orders board', 'Incoming home kitchen orders and prep controls.', view => follow(view, '/kitchen?business=ammas-table', '')),
    scene('manage', 'Home kitchen studio', 'Cooking days, prep lead time, neighborhood delivery radius, and address privacy.', async (view) => {
      await follow(view, '/manage?business=ammas-table', '')
      await until(view, `Boolean(document.querySelector('#home-kitchen-studio'))`, 'the home kitchen studio controls to render')
    }),
  ],
)

function courier(id: string, email: string, person: string, prefix = ''): Story<View> {
  return story(
    id,
    prefix ? `${person}: a courier, in German` : `${person}: carrying orders`,
    prefix
      ? `${person}. The courier console in German, on a phone.`
      : `${person}. A courier works from a phone: what to collect, where it goes, and what the day has earned.`,
    PHONE,
    [
      scene('account', 'The account page', 'A courier is offered the console and their own earnings.', view => signIn(view, email, person, prefix)),
      scene('console', 'Courier console', 'Whether they are online, the order to collect, the drop after it, and the day so far.', view => follow(view, '/courier', prefix)),
      scene('earnings', 'Earnings', 'Fees and tips, and every delivery behind them.', view => follow(view, '/earnings', prefix)),
    ],
  )
}

const operations = story(
  'operations',
  'Operations',
  'Nadia Osei, who runs the marketplace. The screens nobody else has: whether the site is keeping its own promises, every listing, the requests from businesses, and every party\'s ledger.',
  DESKTOP,
  [
    scene('account', 'The account page', 'Operations runs no business, so the links are the ones about the whole marketplace.', view => signIn(view, 'ops@tipami.test', 'Nadia Osei', '')),
    scene('admin', 'Guards and listings', 'What the site promises about itself, checked against what is stored, and every listing with the means to take it down.', view => follow(view, '/admin', '')),
    scene('claims', 'Claims', 'Businesses asking to take over their listing, or to come off it.', view => follow(view, '/claims', '')),
    scene('earnings', 'Every ledger', 'Balances for every business and courier, grouped by currency.', view => follow(view, '/earnings', '')),
  ],
)

export default defineStoryConfig({
  title: 'User stories',
  outDir: 'docs/stories',
  holdMs: 500,
  timeoutMs: 90_000,
  // The screens these stories walk. A change to any of them makes
  // `buddy docs:stories --check` say the recordings are out of date.
  inputs: [
    'app/Actions/Account/surfaces.ts',
    'app/Permissions.ts',
    'resources/partials/chrome.stx',
    'resources/partials/place-body.stx',
    'resources/components/BuyerLoyaltyStrip.stx',
    'resources/components/DineOutDiscovery.stx',
    'resources/components/FarmSeasonPanel.stx',
    'resources/components/HomeKitchenControls.stx',
    'resources/components/KitchenBusyBar.stx',
    'resources/components/MerchantGrowthTools.stx',
    'resources/components/OperatorHeaderCard.stx',
    'resources/components/PlaceWaitlistWidget.stx',
    'resources/components/TrackOrderSupport.stx',
    'resources/views/discover.stx',
    'resources/views/index.stx',
  ],
  stories: [
    guest,
    customer,
    restaurant('restaurant', 'nonna@tipami.test', 'Pia Marchetti', 'nonna-pia', 'Nonna Pia'),
    twoRestaurants,
    restaurant('restaurant-de', 'laterne@tipami.test', 'Sabine Wirtz', 'zur-schwebenden-laterne', 'Zur Schwebenden Laterne', '/de'),
    farm('farm', 'cardoon@tipami.test', 'Iris Calloway', 'cardoon-farm', 'Cardoon Farm'),
    farm('farm-de', 'berkelaue@tipami.test', 'Jost Wiggering', 'hofladen-berkelaue', 'Hofladen Berkelaue', '/de'),
    homeKitchen,
    courier('courier', 'courier@tipami.test', 'Rosa Delgado'),
    courier('courier-de', 'courier-de@tipami.test', 'Mara Stein', '/de'),
    operations,
  ],
})
