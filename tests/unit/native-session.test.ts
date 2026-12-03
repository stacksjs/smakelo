import { expect, mock, spyOn, test } from 'bun:test'
import { createNativeApi } from '../../resources/functions/native-api'

test('concurrent native sessions bind to the same secure guest value and sign-out invalidates it', async () => {
  const keychain = new Map<string, string>()
  const bothReadEmpty = Promise.withResolvers<void>()
  let generated = 0
  const secureStorage = {
    get: (key: string) => keychain.get(key) ?? null,
    set: (key: string, value: string) => { keychain.set(key, value) },
    setIfAbsent: mock(async (key: string, value: string) => {
      if (keychain.has(key))
        return false
      keychain.set(key, value)
      return true
    }),
    delete: (key: string) => { keychain.delete(key) },
  }
  const host = { secureStorage, crypto: {
    async randomUUID() {
      const value = crypto.randomUUID()
      if (++generated === 2)
        bothReadEmpty.resolve()
      await bothReadEmpty.promise
      return value
    },
  } }
  const origin = 'https://native-guest.example.invalid'
  const home = createNativeApi(host, origin)
  const checkout = createNativeApi(host, origin)
  const [first, second] = await Promise.all([home.bindSession(), checkout.bindSession()])

  expect(first.scope).toBe(second.scope)
  expect(secureStorage.setIfAbsent).toHaveBeenCalledTimes(2)
  expect(first.scope).toBe(`guest:${keychain.get('tipami.visitor')}`)
  const relaunched = createNativeApi(host, origin)
  expect((await relaunched.bindSession()).scope).toBe(first.scope)
  expect(generated).toBe(2)

  await checkout.clearToken()
  expect(await first.current()).toBe(false)
  expect(await second.current()).toBe(false)
  expect((await relaunched.bindSession()).scope).not.toBe(first.scope)
})

test('native builds without atomic insertion can read a saved guest but cannot create one', async () => {
  const set = mock(() => {})
  const readOptions = { secureStorage: { get: (key: string) => key === 'tipami.visitor' ? 'existingguestfixture' : null, set } }
  expect((await createNativeApi(readOptions).bindSession()).scope).toBe('guest:existingguestfixture')

  const freshOptions = { secureStorage: { get: () => null, set }, crypto: { randomUUID: async () => crypto.randomUUID() } }
  await expect(createNativeApi(freshOptions).bindSession()).rejects.toMatchObject({ code: 'SECURE_SESSION_UNAVAILABLE' })
  expect(set).not.toHaveBeenCalled()
})

test('a native request started by the previous buyer after sign-out never reaches the network', async () => {
  const origin = 'https://native-buyer.example.invalid'
  const store = new Map([['tipami.visitor', 'originalguestfixture']])
  const host = {
    crypto: { randomUUID: async () => crypto.randomUUID() },
    secureStorage: {
      get: (key: string) => store.get(key),
      set: (key: string, value: string) => store.set(key, value),
      setIfAbsent: (key: string, value: string) => {
        if (store.has(key))
          return false
        store.set(key, value)
        return true
      },
      delete: (key: string) => store.delete(key),
    },
  }
  const orders = createNativeApi(host, origin)
  const account = createNativeApi(host, origin)
  await account.saveToken('fixture:previous-buyer')
  const previous = await orders.bindSession()
  await account.clearToken()
  const replacement = await account.bindSession()

  const network = spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [] }))
  try {
    await expect(previous.send('/api/orders/mine')).rejects.toThrow('Your session changed')
    expect(network).not.toHaveBeenCalled()
    expect(await replacement.send('/api/orders/mine')).toMatchObject({ ok: true, body: { data: [] } })
    expect(network.mock.calls.map(([url, options]) => ({ url, headers: options?.headers }))).toEqual([{
      url: `${origin}/api/orders/mine`,
      headers: expect.objectContaining({ 'X-Visitor': replacement.scope.slice('guest:'.length) }),
    }])
    expect(new Headers(network.mock.calls[0]?.[1]?.headers).has('Authorization')).toBe(false)
  }
  finally {
    network.mockRestore()
  }
})

test('authenticates the native shell from its secure store and removes the old WebView bearer', async () => {
  const origin = 'https://native-session.example.invalid'
  const browser = new Map([['tipami.auth', 'legacy-demo-token']])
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
    expect(browser.get('tipami.auth')).toBe('legacy-demo-token')
    expect(keychain.size).toBe(0)

    host.craft.secureStorage = secureStorage
    secureStorage.set.mockImplementationOnce(async () => {})
    expect(await session.loadAuthToken()).toBe('')
    expect(browser.get('tipami.auth')).toBe('legacy-demo-token')
    expect(keychain.size).toBe(0)
    secureStorage.set.mockClear()
    await Promise.all([session.apiGet('/api/me'), session.apiGet('/api/orders/mine')])
    expect(secureStorage.set).toHaveBeenCalledTimes(1)
    expect(keychain.get(key)).toBe('legacy-demo-token')
    expect(browser.has('tipami.auth')).toBe(false)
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
