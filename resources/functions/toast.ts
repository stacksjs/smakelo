export const TOAST_EVENT = 'tipami:toast'

export type ToastTone = 'default' | 'success' | 'warning'

export interface ToastDetail {
  id: number
  message: string
  tone: ToastTone
}

let nextToastId = 1

export function showToast(message: string, tone: ToastTone = 'default'): void {
  const clean = String(message || '').trim()
  if (!clean || typeof globalThis.dispatchEvent !== 'function')
    return
  const detail: ToastDetail = { id: nextToastId++, message: clean, tone }
  globalThis.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail }))
}
