import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineCommand, log } from '@stacksjs/cli'
import { isRetiredOsmListing } from '../../database/data/retired-osm-listings'
import type { Region } from '../Actions/Business/regions'
import { REGIONS, regionBySlug } from '../Actions/Business/regions'

/**
 * Import real businesses from OpenStreetMap, one region at a time.
 *
 * The listing half of Tipami is real places or it is nothing: a directory of
 * invented restaurants demonstrates a directory of invented restaurants. OSM
 * is the right source because it is open (ODbL, attributed on every page) and
 * because its data is contributed by people who go to these places.
 *
 * The result is written to a checked-in file rather than fetched at seed time.
 * A deploy that depends on Overpass being up is a deploy that fails on a
 * Tuesday for reasons nobody can act on, and a demo whose contents change
 * under it is one where a screenshot stops matching.
 *
 * One file per region, named after it, because that is the unit somebody
 * re-imports: Wuppertal gaining a restaurant should not rewrite the Los
 * Angeles file and put four hundred unrelated lines in the diff.
 *
 * These places have not agreed to anything. They are listed and searchable and
 * that is all: no reviews, no orders, and a claim form that leads with taking
 * the listing down.
 */

interface OsmElement {
  id: number
  type: 'node'
  lat: number
  lon: number
  tags: Record<string, string>
}

const amenities = new Map([['restaurant', 'restaurant'], ['cafe', 'cafe']])
const shops = new Map([['bakery', 'bakery'], ['greengrocer', 'grocery'], ['farm', 'farm']])
const weekdays = new Map(['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'].map((day, i) => [day, i]))

/** The export name and file each region's listings are written to. */
function fileFor(region: Region): { path: string, constant: string } {
  const suffix = region.slug === 'los-angeles' ? '' : `-${region.slug}`
  const constant = region.slug === 'los-angeles'
    ? 'OSM_LISTINGS'
    : `OSM_LISTINGS_${region.slug.toUpperCase().replace(/-/g, '_')}`

  return { path: `osm-listings${suffix}.ts`, constant }
}

function queryFor(region: Region): string {
  const box = `${region.box.south},${region.box.west},${region.box.north},${region.box.east}`

  return `[out:json][timeout:90];
(
  node["amenity"~"^(restaurant|cafe)$"]["name"](${box});
  node["shop"~"^(bakery|greengrocer|farm)$"]["name"](${box});
);
out body 400;`
}

export default defineCommand((cli) => {
  cli
    .command('import:places', 'Fetch real listings for a region from OpenStreetMap')
    .option('--region <slug>', `Which region: ${REGIONS.map(region => region.slug).join(', ')}`, { default: 'los-angeles' })
    .option('--limit <count>', 'How many to keep', { default: 250 })
    .option('--output <file>', 'Write a reviewable JSON snapshot instead of the seed file')
    .action(async (options: { region?: string, limit?: number, output?: string }) => {
      const region = regionBySlug(options.region)

      if (!region)
        throw new Error(`Unknown region "${options.region}".`)
      const limit = Number(options.limit ?? 250)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 400)
        throw new Error('Choose an import limit between 1 and 400.')

      log.info(`Asking Overpass for restaurants, cafes and food shops around ${region.name}...`)

      const response = await fetch('https://overpass-api.de/api/interpreter', {
        method: 'POST',
        signal: AbortSignal.timeout(105_000),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          // Overpass answers 406 to a request with no User-Agent. Saying who
          // is asking is also just good manners toward a volunteer-run service.
          'User-Agent': 'Tipami/0.1 (demonstration app; https://tipami.org)',
        },
        body: `data=${encodeURIComponent(queryFor(region))}`,
      })

      if (!response.ok)
        throw new Error(`Overpass answered ${response.status}.`)

      const payload = await response.json() as { elements?: OsmElement[], remark?: string }
      if (payload.remark || !Array.isArray(payload.elements))
        throw new Error('Overpass returned an incomplete snapshot.')
      const elements = payload.elements

      log.info(`Overpass returned ${elements.length} places`)

      const seen = new Set<string>()
      const listings = []

      for (const element of elements) {
        const listing = shape(element, region)

        if (!listing || isRetiredOsmListing(region.slug, listing.sourceId, listing.slug))
          continue

        // Two nodes for one restaurant is normal in OSM: a building and a
        // point, or an old entry nobody deleted. Slug collision catches most
        // of it; the rest is not worth a fuzzy match on a demo.
        if (seen.has(listing.slug))
          continue

        seen.add(listing.slug)
        listings.push(listing)

        if (listings.length >= limit)
          break
      }

      if (!listings.length)
        throw new Error('The snapshot contains no usable listings.')

      if (options.output) {
        writeFileSync(options.output, JSON.stringify({ region: region.slug, listings }, null, 2) + '\n', { flag: 'wx' })
        log.success(`Saved ${listings.length} listings to ${options.output}`)
        return
      }

      const file = fileFor(region)
      const target = join(process.cwd(), 'database', 'data', file.path)

      writeFileSync(target, render(listings, region, file.constant))

      const withHours = listings.filter(listing => listing.hours.length > 0).length

      log.success(`Wrote ${listings.length} ${region.name} listings (${withHours} with hours) to database/data/${file.path}`)
    })
})

function shape(element: OsmElement, region: Region) {
  const tags = element.tags ?? {}
  const name = clean(tags.name ?? '', 60)

  if (element.type !== 'node' || !Number.isSafeInteger(element.id) || element.id < 1
    || !name || !slugify(name) || !Number.isFinite(element.lat) || !Number.isFinite(element.lon))
    return null

  const type = amenities.get(tags.amenity ?? '') ?? shops.get(tags.shop ?? '')
  if (!type)
    return null

  const parts = [tags['addr:housenumber'], tags['addr:street']]
  const street = (region.addressStyle === 'street-first' ? parts.reverse() : parts)
    .filter(Boolean)
    .join(' ')

  /*
   * A listing with no street is kept, because the map pin is the thing that
   * matters and OSM's coordinates are good. It just says less.
   */
  return {
    name,
    source: 'osm' as const,
    sourceId: `node/${element.id}`,
    // Two towns three thousand miles apart both have a Ristorante Roma, and a
    // slug is the primary key the seeder deduplicates on. Prefixing everything
    // outside the first region keeps the older Los Angeles slugs - and the
    // URLs somebody may have linked to - exactly as they were.
    slug: region.slug === 'los-angeles' ? slugify(name) : `${region.slug}-${slugify(name)}`,
    type,
    cuisine: clean(cuisine(tags), 200),
    description: '',
    address: clean(street, 500),
    city: clean(tags['addr:city'] ?? '', 120) || region.cityFallback,
    postalCode: clean(tags['addr:postcode'] ?? '', 30),
    latitude: Number(element.lat.toFixed(6)),
    longitude: Number(element.lon.toFixed(6)),
    priceTier: 2,
    region: region.slug,
    hours: parseHours(String(tags.opening_hours ?? '')),
  }
}

function clean(value: string, max: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, max).trim()
}

/** OSM's `cuisine` tag is semicolon-separated and lowercase with underscores. */
function cuisine(tags: Record<string, string>): string {
  const raw = String(tags.cuisine ?? '').split(';').filter(Boolean).slice(0, 2)

  if (raw.length === 0)
    return tags.amenity === 'cafe' ? 'Coffee' : ''

  return raw
    .map(word => word.replace(/_/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase()))
    .join(', ')
}

/**
 * Parse the common shapes of OSM `opening_hours`, and only those.
 *
 * The full grammar has holidays, seasons, sunset offsets and comments. A
 * partial parser that guesses would produce a business that claims to be open
 * when it is shut, which is worse than one that says nothing: `openStatus`
 * already treats absent hours as unknown rather than as closed, so leaving
 * them out is the honest failure.
 */
function parseHours(value: string): Array<{ day: number, open: number, close: number }> {
  if (!value)
    return []

  if (value.trim() === '24/7')
    return [0, 1, 2, 3, 4, 5, 6].map(day => ({ day, open: 0, close: 1440 }))

  const out: Array<{ day: number, open: number, close: number }> = []

  for (const rule of value.split(';')) {
    const match = rule.trim().match(/^([A-Za-z,\-]+)\s+(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/)

    if (!match)
      return []

    const [, dayPart, openHour, openMinute, closeHour, closeMinute] = match
    const open = Number(openHour) * 60 + Number(openMinute)
    const close = Number(closeHour) * 60 + Number(closeMinute)
    if (Number(openMinute) > 59 || Number(closeMinute) > 59 || open >= 1440 || close >= 2880 || close === open || close > open + 1440)
      return []
    const endsAt = close < open ? close + 1440 : close

    for (const token of String(dayPart).split(',')) {
      const range = token.trim().toLowerCase().split('-')
      const from = weekdays.get(range[0] ?? '')
      const to = range.length > 1 ? weekdays.get(range[1] ?? '') : from

      if (from === undefined || to === undefined)
        return []

      // Ranges wrap: "Th-Mo" is Thursday through Monday, not an error.
      for (let day = from; ; day = (day + 1) % 7) {
        out.push({ day, open, close: endsAt })

        if (day === to)
          break
      }
    }
  }

  // Split days require a complete schedule. Reject ambiguous input as a whole.
  if (new Set(out.map(entry => entry.day)).size !== out.length)
    return []
  return out.sort((a, b) => a.day - b.day)
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
}

function render(listings: unknown[], region: Region, constant: string): string {
  return `/**
 * Real places around ${region.name}, imported from OpenStreetMap.
 *
 * Generated by \`buddy import:places --region ${region.slug}\`. Do not edit by
 * hand: the curated listings live in \`businesses.ts\`, which is where a
 * correction belongs.
 *
 * These businesses have agreed to nothing. They are listed and searchable and
 * that is all: no reviews, no orders, and a claim form that leads with taking
 * the listing down. Data from OpenStreetMap contributors, ODbL.
 */

import type { SeedBusiness } from './businesses'

export const ${constant}: SeedBusiness[] = ${JSON.stringify(listings, null, 2)}
`
}
