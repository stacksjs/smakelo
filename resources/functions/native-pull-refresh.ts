import { state } from '@stacksjs/stx'

export function useNativePullRefresh(load: () => Promise<unknown> | void) {
  const refreshing = state(false)

  async function pullRefresh() {
    if (refreshing())
      return
    refreshing.set(true)
    try {
      await load()
    }
    finally {
      refreshing.set(false)
    }
  }

  return { refreshing, pullRefresh }
}
