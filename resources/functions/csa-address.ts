import { send } from './session'

export async function confirmShareAddress(businessSlug: string, address: { line: string, city: string, postalCode: string }) {
  const response = await send('/api/addresses/confirm', { businessSlug, ...address })
  const payload = await response.json()
  return response.ok ? { token: String(payload.data.confirmationToken) } : { error: String(payload.message ?? '') }
}
