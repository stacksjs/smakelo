import type { NativeCraft } from '@stacksjs/stx/native'
import { createNativeApi } from './functions/native-api'
import { runNativeCourierLocation } from './functions/native-courier-location'

/** Keep courier location uploads active across tabs while Craft routes the registered deep links. */
export default function app(host: NativeCraft): () => void {
  return runNativeCourierLocation(host, createNativeApi(host))
}
