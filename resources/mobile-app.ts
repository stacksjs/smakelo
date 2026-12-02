import type { NativeCraft } from '@stacksjs/stx/native'
import { createNativeApi } from './functions/native-api'
import { runNativeCourierLocation } from './functions/native-courier-location'
import { runNativeCourierOffers } from './functions/native-courier-offers'

/** Keep courier location and offer notification handling active across tabs. */
export default function app(host: NativeCraft): () => void {
  const api = createNativeApi(host)
  const stopLocation = runNativeCourierLocation(host, api)
  const stopOffers = runNativeCourierOffers(host, api)
  return () => {
    stopLocation()
    stopOffers()
  }
}
