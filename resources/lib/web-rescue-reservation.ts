import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { authToken, send, visitorToken } from '../functions/session'
import { readRescueConfirmation, rescueAttemptRejected } from './rescue-reservation'

export async function reserveRescueBag(bagId: number) {
  const bearer = authToken()
  const scope = bytesToHex(sha256(utf8ToBytes(bearer ? `session:${bearer}` : `guest:${visitorToken()}`)))
  const key = `tipami.rescue:${scope}:${bagId}`
  const attemptKey = localStorage.getItem(key) ?? crypto.randomUUID()
  localStorage.setItem(key, attemptKey)
  const response = await send(`/api/surplus/${bagId}/reserve`, { quantity: 1, attemptKey })
  const body = await response.json()
  const confirmation = response.ok ? readRescueConfirmation(body) : null
  const rejected = rescueAttemptRejected(response.status)
  if ((confirmation || rejected) && localStorage.getItem(key) === attemptKey)
    localStorage.removeItem(key)
  if (!confirmation && !rejected)
    throw new Error('The rescue reservation could not be confirmed.')
  return { confirmation, message: typeof body?.message === 'string' ? body.message : '' }
}
