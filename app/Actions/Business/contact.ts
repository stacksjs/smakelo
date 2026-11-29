/** Public contact links used by place pages and the Marketplace editor. */
export function businessPhone(value: unknown): string {
  if (typeof value !== 'string' || !/^\+?[0-9 .()-]+$/.test(value))
    return ''
  const digits = value.replace(/\D/g, '')
  return digits.length >= 5 && digits.length <= 15 ? `tel:${value.startsWith('+') ? '+' : ''}${digits}` : ''
}

export function businessWebsite(value: unknown): string {
  if (typeof value !== 'string' || /\s/.test(value) || !/^https?:\/\//i.test(value))
    return ''
  try {
    const url = new URL(value)
    return url.username || url.password ? '' : url.href
  }
  catch {
    return ''
  }
}
