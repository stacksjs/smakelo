import type { Permission } from '../../Permissions'
import type { OperatedBusiness, Viewer } from './access'
import { db } from '@stacksjs/database'
import { env } from '@stacksjs/env'
import { dashboardOrigin } from '../../../config/dashboard'
import { permissions } from '../../Permissions'
import { businessesFor, can, courierFor, isAdmin } from './access'

/**
 * What a signed-in person can actually open.
 *
 * Every operator screen used to be reached by knowing a URL - `/manage`
 * needed `?business=marisol-cocina`, `/courier` needed an id off a list of
 * every courier in the system. That works for somebody reading the source and
 * for nobody else, and with the routes now behind a team it does not work at
 * all: guessing a slug gets a 403.
 *
 * So the account answers the question instead. One call says who you are, what
 * you run, and which screens that entitles you to, and the pages resolve
 * themselves from it: a merchant with one restaurant lands on it, one with two
 * is offered both.
 */

export interface Surface {
  /** What to call it on a link. */
  key: string
  href: string
  /** Which business it is about, when it is about one. */
  businessSlug?: string
}

export interface MeState {
  user: { id: number, name: string, email: string }
  roles: string[]
  permissions: Permission[]
  businesses: OperatedBusiness[]
  courier: { id: number, name: string } | null
  /** The screens to offer, already filtered to what this person may open. */
  surfaces: Surface[]
}

/**
 * Everything the operator surfaces need, in one call.
 *
 * The permission list is included because the pages branch on it - a farm's
 * manage screen shows shares and a restaurant's does not - and shipping the
 * answer beats every page re-deriving it from a role name.
 */
export async function meState(viewer: Viewer | null): Promise<MeState | null> {
  if (!viewer)
    return null

  const businesses = await businessesFor(viewer)
  const courier = await courierFor(viewer)

  const granted = new Set<Permission>()

  for (const role of viewer.roles)
    for (const permission of permissions.forRole(role))
      granted.add(permission)

  const surfaces: Surface[] = []

  /*
   * Grouped by business rather than by screen.
   *
   * Somebody who runs two places reads this list as two groups of four, not as
   * four pairs: the question they are answering is "which of my restaurants",
   * and only then "which screen". Everything that is not about one business -
   * the courier screen, operations, the whole balance sheet - comes after.
   */
  for (const business of businesses) {
    if (granted.has('business.board'))
      surfaces.push({ key: 'kitchen', href: `/kitchen?business=${business.slug}`, businessSlug: business.slug })

    if (granted.has('business.manage'))
      surfaces.push({ key: 'manage', href: `/manage?business=${business.slug}`, businessSlug: business.slug })

    // Only where there are tables. The codes page answers 404 for a place
    // that does not serve at one, so offering it to a farm was a link on the
    // account page that went nowhere.
    if (granted.has('business.codes') && business.offersDineIn)
      surfaces.push({ key: 'codes', href: `/codes/${business.slug}`, businessSlug: business.slug })

    // A business's own statement, unless this person reads every party's - in
    // which case one link to the balance sheet says more than one per place.
    if (granted.has('earnings.read.own') && !granted.has('earnings.read.all'))
      surfaces.push({ key: 'earnings', href: `/earnings?party=business:${business.id}`, businessSlug: business.slug })
  }

  if (courier) {
    surfaces.push({ key: 'courier', href: `/courier?courier=${courier.id}` })

    if (granted.has('earnings.read.own') && !granted.has('earnings.read.all'))
      surfaces.push({ key: 'earnings', href: `/earnings?party=courier:${courier.id}` })
  }

  if (granted.has('earnings.read.all'))
    surfaces.push({ key: 'earnings', href: '/earnings' })

  if (isAdmin(viewer) && env.APP_ENV === 'production')
    surfaces.push({ key: 'dashboard', href: `${dashboardOrigin}/marketplace` })

  if (granted.has('guards.read'))
    surfaces.push({ key: 'admin', href: '/admin' })

  if (granted.has('claims.read'))
    surfaces.push({ key: 'claims', href: '/claims' })

  return {
    user: { id: viewer.id, name: viewer.name, email: viewer.email },
    roles: viewer.roles,
    permissions: [...granted],
    businesses,
    courier,
    surfaces,
  }
}

/**
 * The one password every seeded account shares.
 *
 * A development fixture. The seeder imports it from here so there is one place
 * it is spelled. Nothing the site serves carries it.
 */
export const DEMO_PASSWORD = 'tipami-demo'
export const DEMO_OPERATOR_EMAIL = 'ops@tipami.test'

export interface DemoAccount {
  id: number
  email: string
  name: string
  role: string
  /** What they run, so the list explains itself. */
  runs: string[]
  isAdmin: boolean
}

/**
 * The seeded accounts, for the debug bar's "sign in as" list.
 *
 * Every one is invented, on a `.test` domain that cannot receive mail. They
 * used to be listed on the sign-in page itself, password and all, which made
 * the page a demonstration rather than a sign-in page. Development still needs
 * to move between a merchant, a farm, a courier and operations quickly, and
 * that is what the debug bar is for; production does not load it.
 *
 * Read from the database rather than from the seeder's list, so it says what
 * is actually there.
 */
export async function demoAccounts(): Promise<DemoAccount[]> {
  const users = await db.selectFrom('users')
    .select(['id', 'name', 'email'])
    .execute() as Array<{ id: number, name: string, email: string }>

  const accounts: DemoAccount[] = []

  for (const user of users) {
    if (!String(user.email).endsWith('@tipami.test'))
      continue

    const viewer = await import('./access').then(module => module.viewerFor(Number(user.id)))

    if (!viewer)
      continue

    const businesses = await businessesFor(viewer)
    const courier = await courierFor(viewer)

    accounts.push({
      id: Number(user.id),
      email: String(user.email),
      name: String(user.name),
      role: viewer.roles[0] ?? 'customer',
      runs: [...businesses.map(business => business.name), ...(courier ? [courier.name] : [])],
      isAdmin: can(viewer, 'guards.read'),
    })
  }

  // Operations first, then the people who run something, then everyone else.
  const order = ['demo-operator', 'merchant', 'farmer', 'courier', 'customer']

  return accounts.sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role) || a.name.localeCompare(b.name))
}
