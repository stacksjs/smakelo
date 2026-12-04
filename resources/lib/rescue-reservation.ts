export interface RescueConfirmation {
  pickupCode: string
  pickupDate: string | null
  pickupStart: string
  pickupEnd: string
  quantityRemaining: number
}

export function readRescueConfirmation(body: {
  data?: {
    reservation?: { pickupCode?: unknown, pickupDate?: unknown, pickupStart?: unknown, pickupEnd?: unknown }
    quantityRemaining?: unknown
  }
} | null): RescueConfirmation {
  const { pickupCode, pickupDate, pickupStart, pickupEnd } = body?.data?.reservation ?? {}
  const quantityRemaining = body?.data?.quantityRemaining
  if (typeof pickupCode !== 'string' || !pickupCode || typeof pickupStart !== 'string' || !pickupStart || typeof pickupEnd !== 'string' || !pickupEnd
    || typeof quantityRemaining !== 'number' || !Number.isSafeInteger(quantityRemaining) || quantityRemaining < 0)
    throw new Error('The rescue reservation confirmation is incomplete.')
  return { pickupCode, pickupDate: typeof pickupDate === 'string' ? pickupDate : null, pickupStart, pickupEnd, quantityRemaining }
}

export function rescueAttemptRejected(status: number): boolean {
  return status === 404 || status === 409 || status === 422
}
