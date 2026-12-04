import type { NativeCraft } from '@stacksjs/stx/native'
import type { NativeApi } from './native-api'

/**
 * Syncs Craft's native floating trailing tab bar accessory (`layout: 'beside'`)
 * to a round Cart button with a live multi-store count badge, matching the
 * floating bottom dock aesthetic on iOS and Android without stacking a second
 * navigation bar.
 */
export async function syncNativeCartAccessory(
  craft: NativeCraft,
  api: NativeApi,
  title: string,
): Promise<void> {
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
    const navOptions = craft.navigation?.setOptions as ((_opts: Record<string, unknown>) => void) | undefined
    navOptions?.({
      tabAccessory: {
        path: '/carts',
        title,
        symbol: 'cart.fill',
        iconOnly: true,
        layout: 'beside',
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
