import type { NativeCraft } from '@stacksjs/stx/native'
import type { NativeApi } from './native-api'

/**
 * Reads the total item count across every active store cart in native secure
 * storage so both `syncNativeCartAccessory` and `<FloatingSearchBar>` share
 * one source of truth for the cart badge.
 */
export async function readNativeCartCount(
  craft: NativeCraft,
  api: NativeApi,
): Promise<number> {
  try {
    let totalCount = 0
    const buyer = await api.bindExistingSession().catch(() => null)
    if (buyer) {
      const raw = await craft.secureStorage?.get?.(`tipami.carts.index:${api.origin}:${buyer.scope}`)
      if (typeof raw === 'string' && raw) {
        const list = JSON.parse(raw)
        if (Array.isArray(list)) {
          for (const entry of list)
            totalCount += Math.max(0, Number(entry?.itemCount || 0))
        }
      }
    }
    return totalCount
  }
  catch {
    return 0
  }
}

/**
 * Updates the native Cart button with the count across all carts. On Android
 * it floats above the tabs (`layout: 'horizontal'`) so showing it never moves
 * the tab touch targets; on iOS it sits beside the floating bottom bar.
 */
export async function syncNativeCartAccessory(
  craft: NativeCraft,
  api: NativeApi,
  title: string,
): Promise<void> {
  try {
    const totalCount = await readNativeCartCount(craft, api)
    const navOptions = craft.navigation?.setOptions as ((_opts: Record<string, unknown>) => void) | undefined
    navOptions?.({
      tabAccessory: {
        path: '/carts',
        title,
        symbol: 'cart.fill',
        iconOnly: true,
        layout: craft.platform === 'android' ? 'horizontal' : 'beside',
        accessibilityLabel: totalCount > 0 ? `${title}, ${totalCount}` : title,
        ...(totalCount > 0 ? { badge: String(totalCount) } : {}),
      },
    })
  }
  catch {}
}

/** Clears the trailing cart accessory on screens where the user is already viewing carts. */
export function clearNativeCartAccessory(craft: NativeCraft): void {
  try {
    const navOptions = craft.navigation?.setOptions as ((_opts: Record<string, unknown>) => void) | undefined
    navOptions?.({ tabAccessory: null })
  }
  catch {}
}
