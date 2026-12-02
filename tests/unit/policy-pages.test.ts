import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { enterRequestScope, installRequestScope } from '@stacksjs/config'
import { processDirectives } from '@stacksjs/stx'
import { refreshDatabase } from '@stacksjs/testing/database'

refreshDatabase()
installRequestScope()

const root = resolve('resources')

test.each([
  ['en', 'terms', 'Terms of service', 'Availability and changes', 6],
  ['en', 'privacy', 'Privacy policy', 'Changes to this notice', 8],
  ['de', 'terms', 'Nutzungsbedingungen', 'Verfügbarkeit und Änderungen', 6],
  ['de', 'privacy', 'Datenschutzerklärung', 'Änderungen dieser Erklärung', 8],
  ['nl', 'terms', 'Gebruiksvoorwaarden', 'Beschikbaarheid en wijzigingen', 6],
  ['nl', 'privacy', 'Privacybeleid', 'Wijzigingen in dit beleid', 8],
] as const)('compiles the %s %s page with all policy sections', async (locale, page, heading, lastSection, sectionCount) => {
  enterRequestScope(new Request(`https://tipami.test/${locale}/${page}`)).locale = locale
  const filename = resolve(root, 'views', `${page}.stx`)
  const html = await processDirectives(await Bun.file(filename).text(), { __stx_inject_css: false }, filename, {
    root,
    partialsDir: resolve(root, 'partials'),
    componentsDir: resolve(root, 'components'),
    buildMode: 'compile',
    cache: false,
  }, new Set())

  expect(html).toContain(`<html lang="${locale}">`)
  const article = html.match(/<article\b[\s\S]*?<\/article>/)?.[0]
  expect(article).toContain(`>${heading}</h1>`)
  expect(article).toContain(`>${lastSection}</h2>`)
  expect(article?.match(/<section>/g)).toHaveLength(sectionCount)
})
