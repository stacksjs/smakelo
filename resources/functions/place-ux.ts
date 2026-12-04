export interface ViewerDietaryProfile {
  dietaryTags: string[]
  allergenExclusions: string[]
}

export interface DishDietaryBadges {
  matches: string[]
  warnings: string[]
}

const ALLERGEN_SYNONYMS: Record<string, string[]> = {
  eggs: ['egg', 'eggs'],
  nuts: ['nuts', 'nut', 'peanuts', 'peanut', 'tree_nuts', 'almonds', 'walnuts'],
  dairy: ['dairy', 'milk', 'cheese', 'lactose'],
  gluten: ['gluten', 'wheat'],
  shellfish: ['shellfish', 'crustaceans', 'shrimp', 'crab', 'lobster'],
  soy: ['soy', 'soya', 'soybean'],
  sesame: ['sesame'],
}

const DIETARY_LABELS: Record<string, string> = {
  vegetarian: 'Vegetarian',
  vegan: 'Vegan',
  gluten_free: 'Gluten-free',
  halal: 'Halal',
  kosher: 'Kosher',
  dairy_free: 'Dairy-free',
  nut_free: 'Nut-free',
  spicy: 'Spicy',
}

function normalizeToken(value: string): string {
  return String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_')
}

export function matchDishDietary(
  item: { dietaryTags?: string[], allergens?: string[] } | null | undefined,
  profile: ViewerDietaryProfile,
): DishDietaryBadges {
  if (!item || (!profile.dietaryTags.length && !profile.allergenExclusions.length))
    return { matches: [], warnings: [] }

  const itemTags = new Set((item.dietaryTags ?? []).map(normalizeToken))
  const itemAllergens = new Set((item.allergens ?? []).map(normalizeToken))

  const matches: string[] = []
  for (const tag of profile.dietaryTags) {
    const key = normalizeToken(tag)
    if (itemTags.has(key))
      matches.push(DIETARY_LABELS[key] || key.replace(/_/g, ' '))
  }

  const warnings: string[] = []
  for (const excluded of profile.allergenExclusions) {
    const key = normalizeToken(excluded)
    const variants = ALLERGEN_SYNONYMS[key] || [key]
    if (variants.some(v => itemAllergens.has(v)))
      warnings.push(key.replace(/_/g, ' '))
  }

  return { matches, warnings }
}

export function observeMenuSections(onActive: (sectionId: string) => void): () => void {
  const doc = globalThis.document
  if (!doc || typeof IntersectionObserver !== 'function')
    return () => {}

  const nodes = Array.from(doc.querySelectorAll('[id^="menu-section-"]'))
  if (!nodes.length)
    return () => {}

  const visible = new Map<string, number>()
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting)
          visible.set(entry.target.id, entry.boundingClientRect.top)
        else
          visible.delete(entry.target.id)
      }
      if (visible.size > 0) {
        const best = [...visible.entries()].sort((a, b) => Math.abs(a[1]) - Math.abs(b[1]))[0]
        if (best)
          onActive(best[0])
      }
    },
    { rootMargin: '-96px 0px -55% 0px', threshold: [0, 0.25] },
  )

  for (const node of nodes)
    observer.observe(node)

  return () => observer.disconnect()
}

export function bindLightboxKeyboard(handlers: {
  isOpen: () => boolean
  close: () => void
  prev: () => void
  next: () => void
}): () => void {
  const onKeydown = (event: KeyboardEvent) => {
    if (!handlers.isOpen())
      return
    if (event.key === 'Escape') {
      event.preventDefault()
      handlers.close()
    }
    else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      handlers.prev()
    }
    else if (event.key === 'ArrowRight') {
      event.preventDefault()
      handlers.next()
    }
  }
  globalThis.addEventListener?.('keydown', onKeydown)
  return () => globalThis.removeEventListener?.('keydown', onKeydown)
}
