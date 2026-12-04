/**
 * Inspects Tipami's local basket storage (`tipami.cart.<slug>`) so the sticky
 * header can show a live persistent cart badge from any page.
 */

export const CART_CHANGED = 'tipami:cart-changed'

const RECENT_SEARCHES_KEY = 'tipami.recent-searches'
const MAX_RECENT_SEARCHES = 5

export function readRecentSearches(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENT_SEARCHES_KEY)
    if (!raw)
      return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed))
      return []
    return parsed
      .map(item => String(item ?? '').trim())
      .filter(Boolean)
      .slice(0, MAX_RECENT_SEARCHES)
  }
  catch {
    return []
  }
}

export function saveRecentSearch(query: string): string[] {
  const clean = String(query ?? '').trim().slice(0, 80)
  const existing = readRecentSearches()
  if (!clean)
    return existing
  const next = [clean, ...existing.filter(item => item.toLowerCase() !== clean.toLowerCase())].slice(0, MAX_RECENT_SEARCHES)
  try {
    globalThis.localStorage?.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next))
  }
  catch {}
  return next
}

export function clearRecentSearches(): string[] {
  try {
    globalThis.localStorage?.removeItem(RECENT_SEARCHES_KEY)
  }
  catch {}
  return []
}

export function navigateClient(href: string): void {
  if (!href)
    return
  globalThis.location?.assign?.(href)
}

export interface ActiveCartBadge {
  slug: string
  count: number
}

export function readActiveCartBadge(): ActiveCartBadge | null {
  try {
    const storage = globalThis.localStorage
    if (!storage)
      return null

    let best: { slug: string, count: number, savedAt: number } | null = null
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (!key || !key.startsWith('tipami.cart.'))
        continue
      const slug = key.slice('tipami.cart.'.length)
      if (!slug)
        continue
      const raw = storage.getItem(key)
      if (!raw)
        continue
      const parsed = JSON.parse(raw) as { savedAt?: number, lines?: Array<{ quantity?: number }> } | null
      const lines = Array.isArray(parsed?.lines) ? parsed.lines : []
      const count = lines.reduce<number>((sum, item) => {
        const qty = Number(item?.quantity ?? 0)
        return sum + (Number.isFinite(qty) && qty > 0 ? qty : 0)
      }, 0)
      const savedAt = Number(parsed?.savedAt ?? 0)
      if (count > 0 && (!best || savedAt >= best.savedAt))
        best = { slug, count, savedAt }
    }
    return best ? { slug: best.slug, count: best.count } : null
  }
  catch {
    return null
  }
}

export function bindSearchShortcut(onFocus: () => void): () => void {
  const handler = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null
    const tag = target?.tagName?.toLowerCase() ?? ''
    const isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target?.isContentEditable)
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      onFocus()
      return
    }
    if (!isEditable && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === '/') {
      event.preventDefault()
      onFocus()
    }
  }
  globalThis.addEventListener?.('keydown', handler)
  return () => globalThis.removeEventListener?.('keydown', handler)
}

export function focusHeaderSearch(): boolean {
  const input = globalThis.document?.querySelector?.('.storefront-header-search input[type="search"]') as HTMLInputElement | null
  if (!input)
    return false
  input.focus()
  input.select?.()
  return true
}

export function bindEscapeOrOutsideClose(
  selectors: string[],
  onClose: () => void,
): () => void {
  const onClick = (event: MouseEvent) => {
    const target = event.target as Element | null
    if (!target)
      return
    for (const selector of selectors) {
      if (target.closest?.(selector))
        return
    }
    onClose()
  }
  const onKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape')
      onClose()
  }
  globalThis.addEventListener?.('click', onClick)
  globalThis.addEventListener?.('keydown', onKeydown)
  return () => {
    globalThis.removeEventListener?.('click', onClick)
    globalThis.removeEventListener?.('keydown', onKeydown)
  }
}
