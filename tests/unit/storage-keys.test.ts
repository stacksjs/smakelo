import { beforeEach, expect, test } from 'bun:test'
import { adoptLegacyStorage, resetLegacyStorageAdoption, storageKey } from '../../resources/lib/storage-keys'

function memoryStorage(entries: Record<string, string>): Storage {
  const map = new Map(Object.entries(entries))
  return {
    get length() { return map.size },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) },
    clear: () => map.clear(),
  }
}

function install(local: Storage, session: Storage): void {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local })
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: session })
}

beforeEach(() => resetLegacyStorageAdoption())

test('what a Smakelo-era build stored is found again under tipami', () => {
  const local = memoryStorage({
    'smakelo.visitor': 'a1b2',
    'smakelo.auth': 'bearer',
    'smakelo.cart.nonna-pia': '{"lines":[]}',
    'smakelo.track.cursor.19': '1700',
    'theme': 'dark',
  })
  const session = memoryStorage({ 'smakelo.social-invite': '{"challenge":"x"}' })
  install(local, session)

  adoptLegacyStorage()

  expect(local.getItem(storageKey('visitor'))).toBe('a1b2')
  expect(local.getItem('tipami.auth')).toBe('bearer')
  expect(local.getItem('tipami.cart.nonna-pia')).toBe('{"lines":[]}')
  expect(local.getItem('tipami.track.cursor.19')).toBe('1700')
  expect(session.getItem('tipami.social-invite')).toBe('{"challenge":"x"}')
  expect(local.getItem('smakelo.visitor')).toBe(null)
  expect(local.getItem('theme')).toBe('dark')
  expect(local.length).toBe(5)
})

test('an entry already written under the new name is the newer one and wins', () => {
  const local = memoryStorage({ 'smakelo.auth': 'old', 'tipami.auth': 'new' })
  install(local, memoryStorage({}))

  adoptLegacyStorage()

  expect(local.getItem('tipami.auth')).toBe('new')
  expect(local.getItem('smakelo.auth')).toBe(null)
})

test('blocked or partial storage is left alone', () => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('denied') } })
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => null } })

  expect(() => adoptLegacyStorage()).not.toThrow()
})
