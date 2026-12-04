import { toSvg } from 'ts-qr-codes'

/**
 * Generates an inline SVG data URI for any pickup code or share URL so web
 * screens can render scannable QR codes without raw HTML injection.
 */
export function qrDataUri(value: string): string {
  const clean = String(value ?? '').trim()
  if (!clean)
    return ''
  try {
    const svg = toSvg(clean, {
      margin: 1,
      size: 168,
    })
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  }
  catch {
    return ''
  }
}
