import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'

/**
 * Paste-text / structured menu importer for instant merchant onboarding.
 *
 * Parses copied menus (from PDFs, websites, or spreadsheets) into categories,
 * dishes, cent prices, descriptions, dietary tags, and allergen inferences so
 * a restaurant can go live in under 2 minutes without hand-typing 80 items.
 */

export interface ParsedMenuDish {
  name: string
  priceCents: number
  description: string
  dietaryTags: string[]
  allergens: string[]
}

export interface ParsedMenuSection {
  name: string
  items: ParsedMenuDish[]
}

const PRICE_REGEX = /(?:[$€£]\s*|USD\s*|EUR\s*)(\d+(?:[.,]\d{1,2})?)\s*$/i
const TRAILING_NUM_REGEX = /\s+(\d+[.,]\d{2})\s*$/

const DIETARY_PATTERNS: Array<[RegExp, string]> = [
  [/\b(vegan|vg|plant[- ]based)\b/i, 'vegan'],
  [/\b(vegetarian|veg)\b/i, 'vegetarian'],
  [/\b(gluten[- ]free|gf)\b/i, 'gluten-free'],
  [/\b(dairy[- ]free|df)\b/i, 'dairy-free'],
  [/\b(halal)\b/i, 'halal'],
  [/\b(kosher)\b/i, 'kosher'],
  [/\b(spicy|hot|chili|habanero|jalapeno)\b/i, 'spicy'],
  [/\b(keto|low[- ]carb)\b/i, 'keto'],
]

const ALLERGEN_PATTERNS: Array<[RegExp, string]> = [
  [/\b(peanut|peanuts|satay)\b/i, 'peanuts'],
  [/\b(almond|walnut|cashew|pistachio|pecan|hazelnut|tree nut)\b/i, 'tree_nuts'],
  [/\b(milk|cheese|cream|butter|mozzarella|parmesan|cheddar|yogurt)\b/i, 'dairy'],
  [/\b(egg|eggs|aioli|mayo|mayonnaise|brioche)\b/i, 'eggs'],
  [/\b(wheat|flour|bread|pasta|noodle|bun|tortilla|crouton|soy sauce)\b/i, 'wheat'],
  [/\b(soy|tofu|edamame|miso|tamari)\b/i, 'soy'],
  [/\b(shrimp|crab|lobster|prawn|oyster|clam|mussel|shellfish)\b/i, 'shellfish'],
  [/\b(salmon|tuna|cod|halibut|anchovy|sardine|fish)\b/i, 'fish'],
  [/\b(sesame|tahini)\b/i, 'sesame'],
]

function inferTags(text: string): { dietaryTags: string[], allergens: string[] } {
  const dietaryTags = DIETARY_PATTERNS.filter(([re]) => re.test(text)).map(([, tag]) => tag)
  const allergens = ALLERGEN_PATTERNS.filter(([re]) => re.test(text)).map(([, tag]) => tag)
  return { dietaryTags, allergens }
}

function parsePriceCents(line: string): { textWithoutPrice: string, priceCents: number } | null {
  const match = line.match(PRICE_REGEX) ?? line.match(TRAILING_NUM_REGEX)
  if (!match || !match[1])
    return null
  const normalized = match[1].replace(',', '.')
  const amount = Number.parseFloat(normalized)
  if (!Number.isFinite(amount) || amount <= 0 || amount > 5000)
    return null
  const textWithoutPrice = line.slice(0, match.index).replace(/[\s.|:-]+$/, '').trim()
  if (!textWithoutPrice)
    return null
  return { textWithoutPrice, priceCents: Math.round(amount * 100) }
}

export function previewMenuImport(rawText: string): {
  sections: ParsedMenuSection[]
  totalItems: number
} {
  const lines = String(rawText ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)

  const sections: ParsedMenuSection[] = []
  let currentSection: ParsedMenuSection = { name: 'Menu', items: [] }

  for (const line of lines) {
    // Skip divider lines
    if (/^[-=*_]{3,}$/.test(line))
      continue

    const priced = parsePriceCents(line)
    if (priced) {
      // Split inline "Name - Description" when separated by " - " or " | "
      const [rawName, ...descParts] = priced.textWithoutPrice.split(/\s+[-|]\s+/)
      const name = (rawName ?? priced.textWithoutPrice).trim().slice(0, 120)
      const description = descParts.join(' - ').trim().slice(0, 400)
      const combined = `${name} ${description}`
      const { dietaryTags, allergens } = inferTags(combined)

      currentSection.items.push({
        name,
        priceCents: priced.priceCents,
        description,
        dietaryTags,
        allergens,
      })
      continue
    }

    // Section heading (short title or markdown ## heading) vs description for previous item
    const headingMatch = line.match(/^#{1,3}\s+(.+)$/)
    const looksLikeHeading = Boolean(headingMatch)
      || (line.length <= 42 && !/[.,!?]$/.test(line) && (currentSection.items.length === 0 || /^[A-Z0-9 &/]+$/.test(line)))

    if (looksLikeHeading) {
      if (currentSection.items.length > 0)
        sections.push(currentSection)
      const heading = (headingMatch ? headingMatch[1]! : line).replace(/:$/, '').trim().slice(0, 80)
      currentSection = { name: heading || 'Menu', items: [] }
    }
    else if (currentSection.items.length > 0) {
      const prev = currentSection.items[currentSection.items.length - 1]!
      prev.description = prev.description ? `${prev.description} ${line}` : line
      prev.description = prev.description.slice(0, 400)
      const inferred = inferTags(`${prev.name} ${prev.description}`)
      prev.dietaryTags = [...new Set([...prev.dietaryTags, ...inferred.dietaryTags])]
      prev.allergens = [...new Set([...prev.allergens, ...inferred.allergens])]
    }
  }

  if (currentSection.items.length > 0)
    sections.push(currentSection)

  const totalItems = sections.reduce((sum, s) => sum + s.items.length, 0)
  return { sections, totalItems }
}

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'menu'
}

export async function applyMenuImport(
  businessSlug: string,
  sections: ParsedMenuSection[],
): Promise<{ ok: true, categoriesCreated: number, itemsCreated: number } | { ok: false, status: 404 | 422, reason: string }> {
  const validSections = sections
    .map(s => ({
      name: String(s.name ?? '').trim().slice(0, 80) || 'Menu',
      items: (s.items ?? []).filter(i => String(i.name ?? '').trim().length > 0 && Number(i.priceCents) > 0),
    }))
    .filter(s => s.items.length > 0)

  if (validSections.length === 0)
    return { ok: false, status: 422, reason: 'No valid menu items found to import.' }

  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .where('deleted_at', 'is', null)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  return await db.transaction(async () => {
    const existingCategories = await db.selectFrom('categories')
      .where('business_id', '=', Number(biz.id))
      .select(['id', 'name', 'display_order'])
      .execute() as unknown as Array<{ id: number, name: string, display_order: number }>

    const catByLower = new Map(existingCategories.map(c => [c.name.toLowerCase(), Number(c.id)]))
    let nextOrder = existingCategories.reduce((max, c) => Math.max(max, Number(c.display_order ?? 0)), 0) + 1
    let categoriesCreated = 0
    let itemsCreated = 0

    for (const section of validSections) {
      let categoryId = catByLower.get(section.name.toLowerCase())
      if (!categoryId) {
        const created = await db.insertInto('categories').values({
          uuid: crypto.randomUUID(),
          business_id: Number(biz.id),
          name: section.name,
          slug: `${slugify(section.name)}-${crypto.randomUUID().slice(0, 6)}`,
          display_order: nextOrder++,
        } as never).returning(['id']).executeTakeFirst() as { id: number }
        categoryId = Number(created.id)
        catByLower.set(section.name.toLowerCase(), categoryId)
        categoriesCreated++
      }

      for (const item of section.items) {
        await db.insertInto('products').values({
          uuid: crypto.randomUUID(),
          business_id: Number(biz.id),
          category_id: categoryId,
          name: String(item.name).trim().slice(0, 120),
          description: String(item.description ?? '').trim().slice(0, 400),
          price: Math.max(1, Math.round(Number(item.priceCents))),
          is_available: 1,
          preparation_time: 15,
          allergens: JSON.stringify(item.allergens ?? []),
          dietary_tags: JSON.stringify(item.dietaryTags ?? []),
        } as never).executeTakeFirst()
        itemsCreated++
      }
    }

    return { ok: true as const, categoriesCreated, itemsCreated }
  }, sqliteWriteOptions())
}
