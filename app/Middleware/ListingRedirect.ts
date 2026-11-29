import { Middleware } from '@stacksjs/router'
import site from '../../config/site'
import { mergedListingSlug } from '../Actions/Business/listing-redirect'

export default new Middleware({
  name: 'ListingRedirect',
  async handle(request) {
    const url = new URL(request.url)
    const match = /^\/(?:(?<locale>[^/]+)\/)?places\/(?<slug>[^/]+)\/?$/.exec(url.pathname)
    if (!match?.groups?.slug)
      return

    let slug: string
    try {
      slug = decodeURIComponent(match.groups.slug)
    }
    catch {
      return
    }

    const destination = await mergedListingSlug(slug)
    if (!destination)
      return

    const { locales, defaultLocale } = site.i18n
    const locale = match.groups.locale ?? request.headers.get('x-stx-locale') ?? defaultLocale
    const prefix = locale !== defaultLocale && locales.includes(locale) ? `/${locale}` : ''
    throw new Response(null, {
      status: 308,
      headers: { Location: `${prefix}/places/${encodeURIComponent(destination)}${url.search}`, 'Cache-Control': 'no-store' },
    })
  },
})
