import type { NativeCraft } from '@stacksjs/stx/native'
import type { NativeApi } from './native-api'
import { nativeLanguage, onNativeLanguageChange } from './native-language'

type Session = Awaited<ReturnType<NativeApi['bindSession']>>

interface Subscription {
  id: string
  scope: string
  courierId: number
  phase: 'pending' | 'enabled' | 'stopping'
}

interface SigningOut {
  scope: string
  phase: 'signing-out'
}

export function nativeCourierOffers(host: NativeCraft, origin: string) {
  const key = `tipami.courier.offers:${origin}`
  const push = host.push
  const supported = host.platform === 'android' && Boolean(push && host.crypto
    && host.capabilities.storageSetIfAbsent && host.capabilities.storageCompareAndSet)

  const read = () => host.storage.get<Subscription | SigningOut | false>(key)
  const path = (entry: Subscription) => `/api/courier/${entry.courierId}/offer-notifications`

  async function register(session: Session, entry: Subscription, token: string) {
    const result = await session.send(path(entry), 'POST', { deviceId: entry.id, token, locale: nativeLanguage(host) })
    if (!result.ok)
      throw new Error('Could not register this device for courier offers.')
  }

  async function enable(courierId: number, session: Session) {
    if (!supported || !push || !host.crypto || !session.scope.startsWith('session:') || !await session.current())
      throw new Error('Sign in as a courier before enabling offer alerts.')
    const permission = await push.getPermissionStatus()
    if (permission !== 'granted' && await push.requestPermission() !== 'granted')
      return false

    const previous = await read()
    const existing = previous && previous.phase !== 'signing-out' ? previous : null
    if ((previous && previous.phase === 'signing-out' && previous.scope === session.scope) || !await session.current())
      throw new Error('Your session changed. Open this screen again.')
    const entry: Subscription = existing || { id: await host.crypto.randomUUID(), courierId, scope: session.scope, phase: 'pending' }
    if (entry.scope !== session.scope || entry.courierId !== courierId || entry.phase === 'stopping')
      throw new Error('Turn off the previous offer subscription first.')
    if (!existing) {
      const saved = previous === null
        ? await host.storage.setIfAbsent(key, entry)
        : await host.storage.compareAndSet(key, previous, entry)
      if (!saved)
        throw new Error('The device subscription changed. Try again.')
    }

    if (!await session.current()) {
      if (!existing)
        await host.storage.compareAndSet(key, entry, false)
      throw new Error('Your session changed. Open this screen again.')
    }
    const token = await push.register()
    await register(session, entry, token)
    if (entry.phase === 'pending' && !await host.storage.compareAndSet(key, entry, { ...entry, phase: 'enabled' }))
      throw new Error('The device subscription changed. Try again.')
    return true
  }

  async function stop(session: Session, signingOut: SigningOut | false) {
    const entry = await read()
    if (entry && entry.phase !== 'signing-out' && entry.scope !== session.scope)
      return
    if (!entry || entry.phase === 'signing-out') {
      if (signingOut && (!entry || entry.scope !== session.scope)) {
        const saved = entry === null
          ? await host.storage.setIfAbsent(key, signingOut)
          : await host.storage.compareAndSet(key, entry, signingOut)
        if (!saved)
          throw new Error('The device subscription changed. Try again.')
      }
      return
    }
    const stopping: Subscription = { ...entry, phase: 'stopping' }
    if (entry.phase !== 'stopping' && !await host.storage.compareAndSet(key, entry, stopping))
      throw new Error('The device subscription changed. Try again.')
    const result = await session.send(path(entry) + '/unsubscribe', 'POST', { deviceId: entry.id })
    if (!result.ok)
      throw new Error('Could not turn off courier offer alerts.')
    if (!await host.storage.compareAndSet(key, stopping, signingOut) && signingOut)
      throw new Error('The device subscription changed. Try again.')
  }

  async function disable(session: Session) {
    await stop(session, false)
  }

  async function beforeSignOut(session: Session) {
    if (!supported)
      return () => Promise.resolve(false)
    const signingOut: SigningOut = { scope: session.scope, phase: 'signing-out' }
    await stop(session, signingOut)
    return () => host.storage.compareAndSet(key, signingOut, false)
  }

  async function refresh(session: Session, token?: string) {
    const entry = await read()
    if (!supported || !entry || entry.scope !== session.scope || entry.phase !== 'enabled' || !push)
      return
    if (await push.getPermissionStatus() !== 'granted') {
      await disable(session)
      return
    }
    await register(session, entry, token || await push.register())
  }

  return { supported, read, enable, disable, beforeSignOut, refresh }
}

export function runNativeCourierOffers(host: NativeCraft, api: Pick<NativeApi, 'origin' | 'bindSession'>): () => void {
  const offers = nativeCourierOffers(host, api.origin)
  if (!offers.supported || !host.push)
    return () => {}

  let pending = Promise.resolve()
  let disposed = false
  const sync = (token?: string) => {
    pending = pending.then(async () => {
      const entry = await offers.read()
      if (!disposed && entry && entry.phase === 'enabled')
        await offers.refresh(await api.bindSession(), token)
    }).catch(() => {})
  }
  const stopToken = host.push.onToken(sync)
  const stopLanguage = onNativeLanguageChange(host, () => sync())
  const stopState = host.lifecycle.onStateChange(state => { if (state === 'active') sync() })
  const openOffer = (event: Event) => {
    const data = (event as CustomEvent<{ category?: string, courierId?: string, expiresAt?: string }>).detail
    const expiresAt = Number(data?.expiresAt)
    if (data?.category !== 'courier_offer' || !Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000))
      return
    void (async () => {
      const entry = await offers.read()
      if (!entry || entry.phase !== 'enabled' || Number(data.courierId) !== entry.courierId || disposed)
        return
      const session = await api.bindSession()
      if (entry.scope === session.scope && await session.current() && !disposed)
        await host.navigation.open('/courier')
    })().catch(() => {})
  }
  globalThis.addEventListener('craftNotificationResponse', openOffer)
  sync()
  return () => {
    disposed = true
    stopToken()
    stopLanguage()
    stopState()
    globalThis.removeEventListener('craftNotificationResponse', openOffer)
  }
}
