import { expect, test } from 'bun:test'
import { config, enterRequestScope, installRequestScope } from '@stacksjs/config'
import { requestLocale, requestQuery } from '../../app/Actions/Request/context'

test('storefront reads the language and region from its own request scope', async () => {
  installRequestScope()
  const arrivals = Promise.withResolvers<void>()
  const visits = [
    { locale: 'en', region: 'los-angeles' },
    { locale: 'de', region: 'gescher' },
    { locale: 'nl', region: 'wuppertal' },
  ]
  let arrived = 0

  const rendered = await Promise.all(visits.map(visit => Promise.resolve().then(async () => {
    const request = new Request(`https://tipami.test/${visit.locale}/discover?region=${visit.region}`)
    enterRequestScope(request).locale = visit.locale
    if (++arrived === visits.length)
      arrivals.resolve()
    await arrivals.promise
    return { locale: requestLocale(), region: requestQuery().region }
  })))

  expect(rendered).toEqual(visits)
  expect(requestLocale()).toBe(config.app?.locale || 'en')
  expect(requestQuery()).toEqual({})
})
