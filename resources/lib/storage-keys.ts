/**
 * Everything this app keeps in the browser lives under `tipami.`.
 *
 * The app was called Smakelo first, and browsers out there still hold a
 * visitor token, a sign-in, baskets and a courier's unsent positions under
 * `smakelo.`. Reading the new name alone would sign those people out and empty
 * their baskets, so the old entries are moved across once, the first time any
 * module here touches storage. An entry already written under the new name
 * wins: it is the newer one.
 */
const LEGACY_PREFIX = 'smakelo.'
const PREFIX = 'tipami.'

let adopted = false

function adopt(storage: Storage | undefined): void {
  if (!storage || typeof storage.key !== 'function')
    return

  const legacy: string[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (key?.startsWith(LEGACY_PREFIX))
      legacy.push(key)
  }

  for (const key of legacy) {
    const renamed = PREFIX + key.slice(LEGACY_PREFIX.length)
    const value = storage.getItem(key)
    if (value !== null && storage.getItem(renamed) === null)
      storage.setItem(renamed, value)
    storage.removeItem(key)
  }
}

/** Move what an earlier build stored under the old name. Safe to call from every module; it runs once. */
export function adoptLegacyStorage(): void {
  if (adopted)
    return
  adopted = true

  for (const read of [() => globalThis.localStorage, () => globalThis.sessionStorage]) {
    try {
      adopt(read())
    }
    catch {
      // Storage is blocked (private mode, a sandboxed frame): nothing to move.
    }
  }
}

/** For tests: let the next call look again. */
export function resetLegacyStorageAdoption(): void {
  adopted = false
}

export function storageKey(name: string): string {
  return PREFIX + name
}
