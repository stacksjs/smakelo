import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { Font } from 'ts-images'
import { loadFont, parseColor, renderSocialCard } from 'ts-images'
import { projectPath } from '@stacksjs/path'
import { visualFor } from '../Business/identity'
import { businessBySlug } from '../Business/search'
import { publicCuratedList } from '../Social/lists'
import { publicProfile } from '../Social/profile'

/**
 * Dynamic Open Graph social share cards rendered in-memory via `ts-images`.
 *
 * Every restaurant, farm, curated list, and taster profile gets a crisp
 * 1200x630 JPEG card set in Tipami's Geist SemiBold/Medium typography with
 * the brand's tangerine accent and peach/teal ambient glows, cached in memory
 * so repeat link-preview fetches answer instantaneously.
 */

const require = createRequire(import.meta.url)

interface CachedCard {
  bytes: Uint8Array
  at: number
}

const CACHE_TTL_MS = 10 * 60 * 1000
const MAX_CACHE = 80
const cardCache = new Map<string, CachedCard>()

let fontsPromise: Promise<{ titleFont: Font, bodyFont: Font }> | null = null

async function getFonts(): Promise<{ titleFont: Font, bodyFont: Font }> {
  if (!fontsPromise) {
    fontsPromise = Promise.resolve().then(() => {
      const titlePath = require.resolve('@expo-google-fonts/geist/600SemiBold/Geist_600SemiBold.ttf')
      const bodyPath = require.resolve('@expo-google-fonts/geist/500Medium/Geist_500Medium.ttf')
      const titleFont = loadFont(new Uint8Array(readFileSync(titlePath)))
      const bodyFont = loadFont(new Uint8Array(readFileSync(bodyPath)))
      return { titleFont, bodyFont }
    })
  }
  return fontsPromise
}

function cacheGet(key: string): Uint8Array | null {
  const hit = cardCache.get(key)
  if (!hit)
    return null
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cardCache.delete(key)
    return null
  }
  return hit.bytes
}

function cacheSet(key: string, bytes: Uint8Array): void {
  if (cardCache.size >= MAX_CACHE) {
    const oldest = cardCache.keys().next().value
    if (oldest)
      cardCache.delete(oldest)
  }
  cardCache.set(key, { bytes, at: Date.now() })
}

function localPublicFile(webPath: string | null | undefined): string | undefined {
  if (!webPath || !webPath.startsWith('/'))
    return undefined
  const candidate = join(projectPath('public'), webPath.replace(/^\/+/, ''))
  if (existsSync(candidate) && /\.(?:jpe?g|png|webp)$/i.test(candidate))
    return candidate
  return undefined
}

export async function renderTipamiOgCard(input: {
  cacheKey: string
  eyebrow: string
  title: string
  subtitle: string
  foregroundPath?: string
}): Promise<Uint8Array> {
  const cached = cacheGet(input.cacheKey)
  if (cached)
    return cached

  const { titleFont, bodyFont } = await getFonts()
  const foregroundImage = localPublicFile(input.foregroundPath)

  const bytes = await renderSocialCard({
    width: 1200,
    height: 630,
    format: 'jpeg',
    quality: 88,
    surface: {
      color: parseColor('#ffffff'),
      glows: [
        { x: 0.94, y: 0.04, radius: 0.62, color: parseColor('#fa5f2c26') },
        { x: 0.04, y: 0.98, radius: 0.56, color: parseColor('#2ec4b62e') },
      ],
    },
    color: parseColor('#1c1c1e'),
    mutedColor: parseColor('#6b6b73'),
    accent: parseColor('#fa5f2c'),
    brand: 'Tipami',
    eyebrow: input.eyebrow.slice(0, 80),
    title: input.title.slice(0, 72),
    subtitle: input.subtitle.slice(0, 140),
    titleFont,
    bodyFont,
    titleSize: foregroundImage ? 68 : 88,
    subtitleSize: 32,
    eyebrowSize: 26,
    titleLines: 2,
    subtitleLines: 2,
    ...(foregroundImage
      ? {
          foreground: {
            image: foregroundImage,
            radius: 28,
            scale: 0.84,
            borderColor: parseColor('#1c1c1e14'),
            shadow: { blur: 28, offsetY: 14, color: parseColor('#1c1c1e22') },
          },
        }
      : {}),
  })

  cacheSet(input.cacheKey, bytes)
  return bytes
}

export async function renderPlaceOgCard(slug: string): Promise<Uint8Array | null> {
  const found = await businessBySlug(slug)
  if (!found)
    return null

  const b = found.business
  const name = String(b.name ?? slug)
  const placeSlug = String(b.slug ?? slug)
  const cuisine = String(b.cuisine ?? '')
  const type = String(b.type ?? '')
  const city = String(b.city ?? '')
  const description = String(b.description ?? '')
  const isPartner = Number(b.is_partner) === 1
  const ratingCount = Number(b.rating_count ?? 0)
  const ratingAverage = Number(b.rating_average ?? 0)
  const visual = visualFor({ name, slug: placeSlug, type, cuisine })

  const rating = ratingCount > 0 ? `${ratingAverage.toFixed(1)}★ (${ratingCount})` : ''
  const eyebrow = [cuisine || type, city, rating].filter(Boolean).join(' · ')
  const subtitle = description
    || (isPartner
      ? `Order delivery, pickup, or dine-in directly from ${name} on Tipami.`
      : `Discover hours, location, and neighborhood notes for ${name} on Tipami.`)

  return renderTipamiOgCard({
    cacheKey: `place:${placeSlug}:${ratingCount}:${name}`,
    eyebrow: eyebrow || 'Local food on Tipami',
    title: name,
    subtitle,
    foregroundPath: visual.photo,
  })
}

export async function renderListOgCard(slug: string): Promise<Uint8Array | null> {
  const list = await publicCuratedList(slug, null)
  if (!list)
    return null

  const eyebrow = ['Curated list', list.city, `${list.items.length} places`].filter(Boolean).join(' · ')
  const subtitle = list.description
    ? `${list.description} · by ${list.authorName}`
    : `A neighborhood food list by ${list.authorName} on Tipami.`

  return renderTipamiOgCard({
    cacheKey: `list:${list.slug}:${list.items.length}:${list.title}`,
    eyebrow,
    title: list.title,
    subtitle,
    foregroundPath: list.items[0]?.photo,
  })
}

export async function renderPersonOgCard(handle: string): Promise<Uint8Array | null> {
  const profile = await publicProfile(handle, null)
  if (!profile)
    return null

  const eyebrow = [
    profile.city || 'Local taster',
    `${profile.counts.reviews} reviews`,
    profile.counts.lists > 0 ? `${profile.counts.lists} lists` : '',
  ].filter(Boolean).join(' · ')

  const subtitle = profile.bio || `Reviews, photos, and curated neighborhood lists from ${profile.name} on Tipami.`

  return renderTipamiOgCard({
    cacheKey: `person:${profile.handle}:${profile.counts.reviews}:${profile.counts.lists}`,
    eyebrow,
    title: profile.name,
    subtitle,
  })
}
