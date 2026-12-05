/**
 * Inspects Tipami's local basket storage (`tipami.cart.<slug>`) so the sticky
 * header, multi-store Carts page, and Search Hub all see live multi-merchant
 * cart counts and subtotals from any page.
 */
import type { MerchantCartSnapshot, MerchantCartSummary } from '../lib/commerce-extensions'
import { summarizeMerchantCarts, totalCartItemCount } from '../lib/commerce-extensions'

export const CART_CHANGED = 'tipami:cart-changed'

const RECENT_SEARCHES_KEY = 'tipami.recent-searches'
const MAX_RECENT_SEARCHES = 8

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

export function removeRecentSearch(query: string): string[] {
  const target = String(query ?? '').trim().toLowerCase()
  const next = readRecentSearches().filter(item => item.toLowerCase() !== target)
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
  storeCount: number
}

/** Read and summarize every non-empty, non-expired merchant cart stored locally. */
export function readAllActiveCarts(): MerchantCartSummary[] {
  try {
    const storage = globalThis.localStorage
    if (!storage)
      return []

    const snapshots: MerchantCartSnapshot[] = []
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
      const parsed = JSON.parse(raw) as {
        savedAt?: number
        businessName?: string
        photo?: string
        currency?: string
        lines?: Array<{ productId?: number, name?: string, quantity?: number, unitCents?: number }>
      } | null
      const lines = Array.isArray(parsed?.lines) ? parsed.lines : []
      snapshots.push({
        slug,
        businessName: parsed?.businessName,
        photo: parsed?.photo,
        currency: parsed?.currency,
        savedAt: Number(parsed?.savedAt ?? Date.now()),
        lines: lines.map(item => ({
          productId: Number(item?.productId ?? 0),
          name: typeof item?.name === 'string' ? item.name : '',
          quantity: Number(item?.quantity ?? 0),
          unitCents: Number(item?.unitCents ?? 0),
        })),
      })
    }

    return summarizeMerchantCarts(snapshots)
  }
  catch {
    return []
  }
}

/** Read the raw stored cart JSON for one merchant (used to support 1-tap Undo after removal). */
export function readStoredCartRaw(slug: string): string | null {
  try {
    return globalThis.localStorage?.getItem(`tipami.cart.${slug}`) ?? null
  }
  catch {
    return null
  }
}

/** Restore a previously removed merchant cart snapshot and notify listeners. */
export function restoreStoredCartRaw(slug: string, rawJson: string): void {
  try {
    if (!slug || !rawJson)
      return
    globalThis.localStorage?.setItem(`tipami.cart.${slug}`, rawJson)
    globalThis.dispatchEvent?.(new CustomEvent(CART_CHANGED))
  }
  catch {}
}

/** Remove one merchant's stored cart and notify listeners. */
export function removeStoredCart(slug: string): void {
  try {
    globalThis.localStorage?.removeItem(`tipami.cart.${slug}`)
    globalThis.dispatchEvent?.(new CustomEvent(CART_CHANGED))
  }
  catch {}
}

/** Write a reconstructed reorder cart directly into `tipami.cart.<slug>`. */
export function writeReorderCart(
  slug: string,
  businessName: string,
  currency: string,
  lines: Array<{ productId: number, name: string, quantity: number, unitPriceCents: number, modifierIds: number[], modifierNames: string[], notes: string }>,
): void {
  try {
    const payload = {
      savedAt: Date.now(),
      businessName,
      currency,
      lines: lines.map(line => ({
        productId: line.productId,
        name: line.name,
        unitCents: line.unitPriceCents,
        quantity: line.quantity,
        modifierIds: line.modifierIds,
        labels: line.modifierNames,
        notes: line.notes,
      })),
    }
    globalThis.localStorage?.setItem(`tipami.cart.${slug}`, JSON.stringify(payload))
    globalThis.dispatchEvent?.(new CustomEvent(CART_CHANGED))
  }
  catch {}
}

export function readActiveCartBadge(): ActiveCartBadge | null {
  const carts = readAllActiveCarts()
  if (carts.length === 0)
    return null
  return {
    slug: carts[0]!.slug,
    count: totalCartItemCount(carts),
    storeCount: carts.length,
  }
}

export function readTotalCartItemCount(): number {
  return totalCartItemCount(readAllActiveCarts())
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
