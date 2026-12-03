import { assignRole } from '@stacksjs/auth'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { syncTeamMemberCount } from '@stacksjs/defaults/app/Actions/Dashboard/Teams/team-member-count'
import { ALL_BUSINESSES } from '../../../database/data/businesses'
import { GUARD } from '../../Permissions'
import { listingCursor, listings } from '../Admin/curation'

const demoPartners = new Set(ALL_BUSINESSES.filter(business => business.partner).map(business => business.slug))

export function demoKitchenRoster(value: string): Map<string, string> {
  if (!value)
    return new Map()

  let roster: unknown
  try {
    roster = JSON.parse(value)
  }
  catch {
    throw new Error('The demo kitchen roster must be a JSON object of partner slugs and bcrypt hashes.')
  }
  if (!roster || typeof roster !== 'object' || Array.isArray(roster))
    throw new Error('The demo kitchen roster must be a JSON object of partner slugs and bcrypt hashes.')

  const credentials = new Map<string, string>()
  for (const [slug, hash] of Object.entries(roster)) {
    if (!demoPartners.has(slug) || typeof hash !== 'string' || !/^\$2b\$(?:12|13|14)\$[./A-Za-z0-9]{53}$/.test(hash))
      throw new Error('The demo kitchen roster contains an unknown partner or an invalid bcrypt hash.')
    credentials.set(slug, hash)
  }
  return credentials
}

/** Reconcile vetted synthetic partners during the normal seed, with no credential resets. */
export async function seedDemoKitchenAccess(credentials: ReadonlyMap<string, string>): Promise<{ created: number, skipped: number }> {
  let created = 0
  let skipped = 0
  if (!credentials.size)
    return { created, skipped }

  await db.transaction(async () => {
    let cursor: string | null = null
    do {
      const page = await listings('', listingCursor(cursor), true)
      for (const listing of page.data) {
        const hash = credentials.get(listing.slug)
        if (!hash || listing.source !== 'partner')
          continue

        const business = await db.selectFrom('businesses').select('team_id').where('id', '=', listing.id).executeTakeFirstOrThrow()
        const teamId = Number(business.team_id)
        const email = `kitchen-${listing.slug}@tipami.test`
        // A team can own multiple businesses. Only seed accounts for teams with a single business.
        const sharedTeam = teamId && await db.selectFrom('businesses').select('id')
          .where('team_id', '=', teamId).where('id', '!=', listing.id).executeTakeFirst()
        const identities = await db.unsafe('SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1', [email]).execute()
        if (!teamId || sharedTeam || identities.length) {
          skipped++
          continue
        }

        const user = await db.insertInto('users').values({
          uuid: crypto.randomUUID(), name: `${listing.name} kitchen`, email, password: hash,
        }).returning('id').executeTakeFirstOrThrow()
        await assignRole(Number(user.id), 'kitchen', GUARD)
        await db.insertInto('team_members').values({
          uuid: crypto.randomUUID(), team_id: teamId, user_id: Number(user.id), role: 'member', status: 'active',
        }).execute()
        await syncTeamMemberCount(teamId)
        created++
      }
      cursor = page.nextCursor
    } while (cursor)
  }, sqliteWriteOptions())

  return { created, skipped }
}
