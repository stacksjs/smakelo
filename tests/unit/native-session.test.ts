import { expect, mock, test } from 'bun:test'

test('authenticates the native shell from its secure store and removes the old WebView bearer', async () => {
  const origin = 'https://native-session.example.invalid'
  const browser = new Map([['smakelo.auth', 'legacy-demo-token']])
  const keychain = new Map<string, string>()
  const secureStorage = {
    get: mock(async (key: string) => keychain.get(key) ?? null),
    set: mock(async (key: string, value: string) => { keychain.set(key, value) }),
    delete: mock(async (key: string) => { keychain.delete(key) }),
  }
  const request = mock(async () => new Response(null, { status: 204 }))
  const global = globalThis
  const previous = Object.getOwnPropertyDescriptors(global)
  const host = Object.assign(new EventTarget(), { craft: {
    platform: 'ios',
    capabilities: { secureStorage: true },
    secureStorage: undefined as typeof secureStorage | undefined,
  } })
  Object.defineProperties(global, {
    window: { configurable: true, value: host },
    location: { configurable: true, value: { origin } },
    localStorage: { configurable: true, value: {
      getItem: (key: string) => browser.get(key) ?? null,
      setItem: (key: string, value: string) => browser.set(key, value),
      removeItem: (key: string) => browser.delete(key),
    } },
    fetch: { configurable: true, value: request },
  })

  try {
    const session = await import('../../resources/functions/session')
    const key = `tipami.session:${origin}`
    expect(await session.loadAuthToken()).toBe('')
    expect(browser.get('smakelo.auth')).toBe('legacy-demo-token')
    expect(keychain.size).toBe(0)

    host.craft.secureStorage = secureStorage
    secureStorage.set.mockImplementationOnce(async () => {})
    expect(await session.loadAuthToken()).toBe('')
    expect(browser.get('smakelo.auth')).toBe('legacy-demo-token')
    expect(keychain.size).toBe(0)
    secureStorage.set.mockClear()
    await Promise.all([session.apiGet('/api/me'), session.apiGet('/api/orders/mine')])
    expect(secureStorage.set).toHaveBeenCalledTimes(1)
    expect(keychain.get(key)).toBe('legacy-demo-token')
    expect(browser.has('smakelo.auth')).toBe(false)
    expect(browser.has('secure_' + key)).toBe(false)
    expect(request).toHaveBeenCalledWith('/api/me', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer legacy-demo-token' }),
    }))

    secureStorage.set.mockImplementationOnce(async () => {})
    await expect(session.setAuthToken('unsaved-demo-token')).rejects.toThrow('Native session could not be saved')
    expect(session.authToken()).toBe('legacy-demo-token')

    await session.setAuthToken('replacement-demo-token')
    expect(session.authToken()).toBe('replacement-demo-token')
    expect(keychain.get(key)).toBe('replacement-demo-token')
    await session.clearAuthToken()
    expect(session.authToken()).toBe('')
    expect(secureStorage.delete).toHaveBeenCalledWith(key)
    expect(keychain.has(key)).toBe(false)
  }
  finally {
    for (const name of ['window', 'location', 'localStorage', 'fetch'] as const) {
      const descriptor = previous[name]
      if (descriptor)
        Object.defineProperty(global, name, descriptor)
      else
        Reflect.deleteProperty(global, name)
    }
  }
})
