export function say(key: string, fallback: string): string {
  const language = (globalThis as typeof globalThis & { Tipami?: { t?: (key: string, fallback: string) => string } }).Tipami
  return language?.t?.(key, fallback) ?? fallback
}
