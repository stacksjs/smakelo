import type { ScreenshotContext } from '@stacksjs/docs/screenshots'
import { defineScreenshotConfig, screensFromViews } from '@stacksjs/docs/screenshots'
import { DEMO_PASSWORD } from '../app/Actions/Account/surfaces'

/**
 * Automated full-app screen inventory for Tipami (`buddy docs:screenshots`).
 *
 * `screensFromViews()` derives the inventory directly from `resources/views/`
 * so new screens are captured automatically and deleted screens are cleaned up.
 * Deterministic filenames under `docs/public/screens/<id>/<profile>-<viewport>.png`
 * let both the generated `docs/screens.md` gallery and authored feature guides
 * stay up to date automatically whenever CI or a developer runs the capture.
 */

const baseUrl = process.env.SCREENSHOT_BASE_URL ?? process.env.STORY_BASE_URL ?? `http://localhost:${process.env.PORT ?? 3000}`

const ACCOUNTS: Record<string, string> = {
  customer: 'customer@tipami.test',
  merchant: 'nonna@tipami.test',
  home_kitchen: 'amma@tipami.test',
  farm: 'cardoon@tipami.test',
  courier: 'courier@tipami.test',
  ops: 'ops@tipami.test',
}

const tokens = new Map<string, string>()

async function accessToken(role: string): Promise<string> {
  const cached = tokens.get(role)
  if (cached)
    return cached

  for (let attempt = 0; attempt < 6; attempt++) {
    const csrfRes = await fetch(`${baseUrl}/api/csrf`, { headers: { Accept: 'application/json' } })
    const setCookie = csrfRes.headers.get('set-cookie') ?? ''
    const csrf = /(?:^|,\s*)X-CSRF-Token=([^;]+)/i.exec(setCookie)?.[1] ?? ''
    const loginRes = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf), 'Cookie': `X-CSRF-Token=${csrf}` } : {}),
      },
      body: JSON.stringify({ email: ACCOUNTS[role], password: DEMO_PASSWORD }),
    })
    if (loginRes.status === 429 && attempt < 5) {
      const retryAfterSec = Number.parseInt(loginRes.headers.get('retry-after') ?? '', 10)
      const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.min(retryAfterSec * 1000 + 500, 35_000) : 12_000
      await Bun.sleep(delayMs)
      continue
    }
    const payload = await loginRes.json().catch(() => null) as { access_token?: string, message?: string } | null
    if (!loginRes.ok || !payload?.access_token)
      throw new Error(`Demo ${role} sign-in failed (${loginRes.status}): ${payload?.message ?? 'no access token'}`)

    tokens.set(role, payload.access_token)
    return payload.access_token
  }

  throw new Error(`Demo ${role} sign-in exhausted rate-limit retries.`)
}

function makeProfile(role: string | null) {
  let prepared = false
  return {
    async prepare({ view }: ScreenshotContext): Promise<void> {
      if (prepared)
        return
      await view.navigate(`${baseUrl}/privacy`)
      await view.evaluate('localStorage.clear()')
      if (role) {
        const token = await accessToken(role)
        await view.evaluate(`localStorage.setItem('tipami.auth', ${JSON.stringify(token)})`)
      }
      prepared = true
    },
  }
}

async function seededTrackPath(): Promise<string> {
  const { db } = await import('@stacksjs/database')
  const order = await db.selectFrom('orders')
    .where('order_type', '=', 'DELIVERY')
    .where('status', '=', 'SHIPPED')
    .where('tracking_token', 'is not', null)
    .orderBy('id', 'desc')
    .select(['tracking_token'])
    .executeTakeFirst() as { tracking_token: string } | undefined

  if (!order)
    throw new Error('No seeded delivery order with tracking_token found. Run `./buddy seed:demo` first.')

  return `/track?code=${encodeURIComponent(String(order.tracking_token))}`
}

async function seededMenuItemId(): Promise<number> {
  const { db } = await import('@stacksjs/database')
  const business = await db.selectFrom('businesses')
    .where('slug', '=', 'nonna-pia')
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (!business)
    throw new Error('No seeded business nonna-pia found. Run `./buddy seed:demo` first.')

  const item = await db.selectFrom('products')
    .where('business_id', '=', business.id)
    .orderBy('id', 'asc')
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (!item)
    throw new Error('No seeded menu item found for nonna-pia. Run `./buddy seed:demo` first.')

  return Number(item.id)
}

async function seededTableCode(): Promise<string> {
  const { db } = await import('@stacksjs/database')
  const table = await db.selectFrom('tables')
    .where('is_active', '=', 1)
    .where('qr_token', 'is not', null)
    .orderBy('id', 'asc')
    .select(['qr_token'])
    .executeTakeFirst() as { qr_token: string } | undefined

  if (!table)
    throw new Error('No seeded dining table QR token found. Run `./buddy seed:demo` first.')

  return `/t/${encodeURIComponent(String(table.qr_token))}`
}

async function readyNoSkeletons({ view }: ScreenshotContext): Promise<boolean> {
  const ok = await view.evaluate(`(() => {
    const main = document.querySelector('main');
    if (!main) return false;
    const skeletons = [...main.querySelectorAll('.skeleton')].some(el => el.offsetParent !== null);
    return !skeletons;
  })()`)
  return Boolean(ok)
}

export default defineScreenshotConfig({
  baseUrl,
  outDir: 'docs/public/screens',
  backend: 'chrome',
  models: false,
  timeoutMs: 90_000,
  retries: 1,
  viewports: [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'mobile', width: 390, height: 844 },
  ],
  profiles: {
    guest: makeProfile(null),
    customer: makeProfile('customer'),
    merchant: makeProfile('merchant'),
    home_kitchen: makeProfile('home_kitchen'),
    farm: makeProfile('farm'),
    courier: makeProfile('courier'),
    ops: makeProfile('ops'),
  },
  coverage: {
    directories: ['resources/views'],
    exclude: {
      'resources/views/errors/404.stx': 'HTTP 404 fallback view rendered for unmatched routes.',
      'resources/views/layouts/default.stx': 'Shared STX layout wrapper rather than a standalone route.',
      'resources/views/layouts/marketing.stx': 'Shared STX marketing layout wrapper rather than a standalone route.',
      'resources/views/partials/theme.stx': 'Shared theme partial included by pages rather than a standalone route.',
    },
  },
  inputs: [
    'resources/partials/chrome.stx',
    'resources/partials/head.stx',
    'resources/partials/place-body.stx',
    'resources/partials/table-manager.stx',
    'resources/partials/table-session.stx',
    'resources/components/ActiveOrderBanner.stx',
    'resources/components/BuyerLoyaltyStrip.stx',
    'resources/components/EmptyStateCard.stx',
    'resources/components/FarmSeasonPanel.stx',
    'resources/components/HomeKitchenControls.stx',
    'resources/components/KitchenBusyBar.stx',
    'resources/components/LoadingScreen.stx',
    'resources/components/ActivityFeed.stx',
    'resources/components/AddToListButton.stx',
    'resources/components/AppDownloadBand.stx',
    'resources/components/MerchantGrowthTools.stx',
    'resources/components/OperatorHeaderCard.stx',
    'resources/components/PlaceWaitlistWidget.stx',
    'resources/components/SocialAuthButton.stx',
    'resources/components/SocialShowcase.stx',
    'resources/components/TrackOrderSupport.stx',
    'public/assets/styles/storefront.css',
    'public/images/logos/tipami.svg',
  ],
  film: {
    secondsPerScreen: 2,
    fps: 10,
    viewports: ['desktop', 'mobile'],
  },
  docs: {
    page: 'docs/screens.md',
    base: '/screens',
    title: 'Every Screen',
    description: 'Every Tipami view captured automatically across guest, buyer, merchant, courier, and operations roles.',
  },
  pages: screensFromViews({
    defaults: {
      waitFor: 'main',
      ready: readyNoSkeletons,
      profiles: ['guest'],
    },
    routes: {
      '/': {
        title: 'Home',
        description: 'Editorial storefront homepage with Yelp/DoorDash-style sticky search, quick category pills, featured kitchens, and 5-column footer.',
        profiles: ['guest'],
      },
      '/discover': {
        title: 'Discover',
        description: 'Full local marketplace directory with dish search, dietary tags, open-now market-time filtering, Bayesian sorting, and interactive map.',
        profiles: ['guest'],
      },
      '/community': {
        title: 'Community',
        description: 'Local tasters to follow, curated neighborhood food lists, and the live Everyone / Following activity stream.',
        profiles: ['guest'],
      },
      '/places/[slug]': {
        title: 'Restaurant storefront',
        description: 'Partner restaurant page with menu, modifiers, popular highlights, live dine-in waitlist widget, opening hours, and reviews.',
        path: '/places/nonna-pia',
        profiles: ['guest'],
      },
      '/home-kitchens': {
        title: 'Home kitchens',
        description: 'Privacy-first neighborhood home kitchens program and local permit guidance.',
        profiles: ['guest'],
      },
      '/partner': {
        title: 'For businesses',
        description: 'Zero-commission merchant onboarding overview for restaurants, farms, and home kitchens.',
        profiles: ['guest'],
      },
      '/terms': {
        title: 'Terms of service',
        description: 'Marketplace terms of service.',
        profiles: ['guest'],
        viewports: ['desktop'],
      },
      '/privacy': {
        title: 'Privacy policy',
        description: 'Data storage and privacy policy.',
        profiles: ['guest'],
        viewports: ['desktop'],
      },
      '/account': {
        title: 'Account hub',
        description: 'Sign-in screen for guests and role-scoped account hub for signed-in buyers.',
        profiles: ['guest', 'customer'],
      },
      '/saved': {
        title: 'Saved places',
        description: 'Saved favorite kitchens and social dining collections synced to the buyer account.',
        profiles: ['customer'],
      },
      '/orders': {
        title: 'Your orders, reorder, and loyalty wallet',
        description: 'Order history with 1-tap reorder shortcuts, Tipami store credit balance, referral code, and punch card progress.',
        profiles: ['customer'],
      },
      '/shares': {
        title: 'Farm shares (CSA)',
        description: 'Active seasonal farm share subscriptions with pause and resume controls.',
        profiles: ['customer'],
      },
      '/track': {
        title: 'Live order tracking and support',
        description: 'Real-time order progress, courier road map, delivery handoff editor, and self-service issue resolution.',
        path: seededTrackPath,
        profiles: ['guest'],
      },
      '/t/[code]': {
        title: 'Dine-in table tab',
        description: 'QR-opened shared restaurant table tab for round-by-round ordering and split-check payment.',
        path: seededTableCode,
        profiles: ['guest'],
      },
      '/kitchen': {
        title: 'Kitchen orders board and busy mode',
        description: 'Live partner kitchen order queue with one-click busy prep bumps, pause controls, and review replies.',
        path: '/kitchen?business=nonna-pia',
        profiles: ['merchant'],
      },
      '/manage': {
        title: 'Merchant management and growth tools',
        description: 'Menu and hours editor paired with 30-day analytics, quick menu text import, real photo uploads, loyalty punch cards, ESC/POS printer config, and live waitlist host stand.',
        path: '/manage?business=nonna-pia',
        profiles: ['merchant'],
      },
      '/codes/[slug]': {
        title: 'Printable table QR codes',
        description: 'Vector QR sheet generator for dining room tables.',
        path: '/codes/nonna-pia',
        profiles: ['merchant'],
      },
      '/earnings': {
        title: 'Earnings and payouts ledger',
        description: 'Double-entry earnings ledger, Stripe Connect payout status, and per-order statements.',
        profiles: ['merchant'],
      },
      '/menu-options': {
        title: 'Dish modifiers and options',
        description: 'Modifier group editor for dish portions, add-ons, and kitchen choices.',
        path: async () => `/menu-options?business=nonna-pia&item=${await seededMenuItemId()}`,
        profiles: ['merchant'],
        viewports: ['desktop'],
      },
      '/menu-item': {
        title: 'Menu item editor',
        description: 'Detailed dish editor for pricing, descriptions, dietary flags, and availability.',
        path: async () => `/menu-item?business=nonna-pia&item=${await seededMenuItemId()}`,
        profiles: ['merchant'],
        viewports: ['desktop'],
      },
      '/menu-availability': {
        title: 'Menu availability windows',
        description: 'Daypart and recurring time-window schedule editor for menus.',
        path: '/menu-availability?business=nonna-pia',
        profiles: ['merchant'],
        viewports: ['desktop'],
      },
      '/review-code': {
        title: 'Printable review QR poster',
        description: 'Printable counter poster linking diners directly to verified reviews.',
        path: '/review-code?business=nonna-pia',
        profiles: ['merchant'],
        viewports: ['desktop'],
      },
      '/courier': {
        title: 'Courier dispatch console',
        description: 'Mobile-first courier shift console with upfront pay transparency, active offers, GPS sharing, and handoff controls.',
        profiles: ['courier'],
      },
      '/admin': {
        title: 'Marketplace operations and guards',
        description: 'Live database invariant guards, review moderation, and listing controls for operations.',
        profiles: ['ops'],
        viewports: ['desktop'],
      },
      '/claims': {
        title: 'Business claims queue',
        description: 'Incoming merchant ownership claims and listing removal requests.',
        profiles: ['ops'],
        viewports: ['desktop'],
      },
      '/dashboard/marketplace': 'Hosted separately on the Stacks Admin Dashboard (https://smakelo-ops.stacksjs.com/marketplace), not the storefront origin.',
      '/errors/404': 'HTTP 404 fallback view rendered for unmatched routes.',
      '/errors/500': {
        title: 'Server error',
        description: 'HTTP 500 page with links back to Home and Discover.',
        expectedStatus: 500,
        waitFor: 'main .console-hero h1',
      },
      '/payment/native': 'Native iOS/Android Stripe browser handoff screen; opened only with a live native checkout handoff token.',
      '/t': 'Legacy query-parameter redirect that forwards to /t/[code], captured above.',
      '/order': 'Single-order tokenized receipt view reached from an order confirmation link or /orders.',
      '/rate': 'Post-delivery tokenized dish and courier rating page requiring a completed order review token.',
    },
    extra: [
      {
        id: 'farm-storefront',
        title: 'Farm storefront and CSA plans',
        path: '/places/cardoon-farm',
        description: 'Local farm storefront showcasing seasonal farm-share boxes alongside single-item ordering.',
        sources: ['resources/views/places/[slug].stx'],
        waitFor: 'main',
        ready: readyNoSkeletons,
        profiles: ['guest'],
      },
      {
        id: 'home-kitchen-studio',
        title: 'Home kitchen operator studio',
        path: '/manage?business=ammas-table',
        description: 'Home kitchen management view with privacy shield, cooking-day toggles, prep lead time, and neighborhood delivery radius.',
        sources: ['resources/views/manage.stx', 'resources/components/HomeKitchenControls.stx', 'resources/components/OperatorHeaderCard.stx'],
        waitFor: 'main',
        ready: readyNoSkeletons,
        profiles: ['home_kitchen'],
      },
      {
        id: 'farm-studio',
        title: 'Farm season and CSA studio',
        path: '/manage?business=cardoon-farm',
        description: 'Local farm management view with CSA share box composer, active/paused plan controls, and member packing roster.',
        sources: ['resources/views/manage.stx', 'resources/components/FarmSeasonPanel.stx', 'resources/components/OperatorHeaderCard.stx'],
        waitFor: 'main',
        ready: readyNoSkeletons,
        profiles: ['farm'],
      },
    ],
  }),
})
