import { packingHoldReasons } from '../Csa/boxes'
import { t } from './translate'

export function farmHoldCopy() {
  return Object.fromEntries(packingHoldReasons.map(reason => [reason, {
    title: t(`farm_holds.${reason}.title`),
    nextStep: t(`farm_holds.${reason}.next_step`),
  }]))
}
