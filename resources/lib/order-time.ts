function orderTimeLocale(): string {
  return globalThis.document?.documentElement?.lang || 'en'
}

export function scheduledTimeLabel(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat(orderTimeLocale(), {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(instant))
}

export function orderDayLabel(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat(orderTimeLocale(), {
    timeZone,
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  }).format(new Date(instant))
}

export function orderSlotLabel(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat(orderTimeLocale(), {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(instant))
}
