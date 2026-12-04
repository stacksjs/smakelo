export interface RescueConfirmation {
  pickupCode: string
  quantityRemaining: number
}

export function readRescueConfirmation(body: {
  data?: { reservation?: { pickupCode?: unknown }, quantityRemaining?: unknown }
} | null): RescueConfirmation {
  const pickupCode = body?.data?.reservation?.pickupCode
  const quantityRemaining = body?.data?.quantityRemaining
  if (typeof pickupCode !== 'string' || !pickupCode || typeof quantityRemaining !== 'number' || !Number.isSafeInteger(quantityRemaining) || quantityRemaining < 0)
    throw new Error('The rescue reservation confirmation is incomplete.')
  return { pickupCode, quantityRemaining }
}

export function rescueAttemptRejected(status: number): boolean {
  return status === 404 || status === 409 || status === 422
}
