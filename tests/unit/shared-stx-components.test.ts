import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { processDirectives } from '@stacksjs/stx'
import { compileScreenSource } from '@stacksjs/stx/native'

const ROOT = process.cwd()
const COMPONENTS_DIR = join(ROOT, 'resources/components')

const sharedComponents = [
  'LoadingScreen',
  'EmptyStateCard',
  'SocialAuthButton',
  'ActiveOrderBanner',
  'BuyerReferrals',
  'SocialProofPill',
  'LocalsSealBadge',
  'ReadAloudButton',
] as const

async function renderWebSnippet(snippet: string): Promise<string> {
  return processDirectives(
    snippet,
    { __stx_inject_css: false },
    join(ROOT, 'resources/views/_shared-test.stx'),
    {
      root: ROOT,
      componentsDir: COMPONENTS_DIR,
      partialsDir: join(ROOT, 'resources/partials'),
      layoutsDir: join(ROOT, 'resources/layouts'),
      buildMode: 'serve',
      cache: false,
    },
    new Set(),
  )
}

describe('shared web and native STX components', () => {
  test('every shared component branches on $native from a single STX source file', () => {
    for (const name of sharedComponents) {
      const source = readFileSync(join(COMPONENTS_DIR, `${name}.stx`), 'utf8')
      expect(source).toContain('@if ($native)')
      expect(source).toContain('@else')
    }
  })

  test('both web views and native screens consume the same shared STX components', () => {
    const webIndex = readFileSync(join(ROOT, 'resources/views/index.stx'), 'utf8')
    const nativeHome = readFileSync(join(ROOT, 'resources/native/Home.stx'), 'utf8')
    expect(webIndex).toContain('<ActiveOrderBanner')
    expect(nativeHome).toContain('<ActiveOrderBanner')
    expect(nativeHome).toContain('<LoadingScreen')

    const webAccount = readFileSync(join(ROOT, 'resources/views/account.stx'), 'utf8')
    const nativeAccount = readFileSync(join(ROOT, 'resources/native/Account.stx'), 'utf8')
    expect(webAccount).toContain('<SocialAuthButton')
    expect(nativeAccount).toContain('<SocialAuthButton')
    expect(webAccount).toContain('<LoadingScreen')
    expect(nativeAccount).toContain('<LoadingScreen')

    const webSaved = readFileSync(join(ROOT, 'resources/views/saved.stx'), 'utf8')
    const nativeSaved = readFileSync(join(ROOT, 'resources/native/Saved.stx'), 'utf8')
    expect(webSaved).toContain('<EmptyStateCard')
    expect(nativeSaved).toContain('<EmptyStateCard')
    expect(webSaved).toContain('<LoadingScreen')
    expect(nativeSaved).toContain('<LoadingScreen')

    const webOrders = readFileSync(join(ROOT, 'resources/views/orders.stx'), 'utf8')
    const nativeOrders = readFileSync(join(ROOT, 'resources/native/Orders.stx'), 'utf8')
    expect(webOrders).toContain('<BuyerReferrals')
    expect(nativeOrders).toContain('<BuyerReferrals')
    expect(webOrders).toContain('<EmptyStateCard')
    expect(nativeOrders).toContain('<EmptyStateCard')
    expect(webOrders).toContain('<LoadingScreen')
    expect(nativeOrders).toContain('<LoadingScreen')

    const webDiscover = readFileSync(join(ROOT, 'resources/views/discover.stx'), 'utf8')
    const webPlace = readFileSync(join(ROOT, 'resources/partials/place-body.stx'), 'utf8')
    const nativePlace = readFileSync(join(ROOT, 'resources/native/Place.stx'), 'utf8')
    expect(webDiscover).toContain('<SocialProofPill')
    expect(nativePlace).toContain('<SocialProofPill')
    expect(webPlace).toContain('<LocalsSealBadge')
    expect(nativePlace).toContain('<LocalsSealBadge')
  })

  test('renders web HTML and Craft native IR cleanly from the same STX components', async () => {
    const webHtml = await renderWebSnippet(`
      <LoadingScreen variant="cards" label="Loading kitchens" />
      <EmptyStateCard icon="i-hugeicons-favourite" symbol="heart" title="Nothing saved" actionLabel="Browse" actionHref="/discover" />
      <SocialAuthButton provider="apple" label="Continue with Apple" href="/auth/apple" configured="true" testID="web-apple-oauth" />
      <SocialAuthButton provider="google" label="Continue with Google" href="/auth/google" configured="true" testID="web-google-oauth" />
      <BuyerReferrals />
      <ActiveOrderBanner eyebrow="Nonna Pia" title="On the way" subtitle="10 min" ctaLabel="Track" href="/track?code=abc" />
      <SocialProofPill label="Loved by Maya" testID="web-social-proof" />
      <LocalsSealBadge label="Recommended by locals" testID="web-locals-seal" />
      <ReadAloudButton selector="main" locale="de" testID="web-read-aloud" />
    `)

    expect(webHtml).toContain('tipami-loading-shell')
    expect(webHtml).toContain('storefront-empty')
    expect(webHtml).toContain('social-auth-btn-apple')
    expect(webHtml).toContain('social-auth-btn-google')
    for (const provider of ['apple', 'google']) {
      const link = webHtml.match(new RegExp(`<a\\b[^>]*data-testid="web-${provider}-oauth"[^>]*>`))?.[0]
      expect(link).toContain('data-stx-no-router')
    }
    expect(webHtml).toContain('order-card home-order')
    expect(webHtml).toContain('id="referral-content"')
    expect(webHtml).toContain('social-proof-pill')
    expect(webHtml).toContain('Loved by Maya')
    expect(webHtml).toContain('locals-seal')
    expect(webHtml).toContain('Recommended by locals')
    expect(webHtml).toContain('read-aloud-btn')

    const nativeCompiled = await compileScreenSource(`
      <script client lang="ts">
      const onTap = () => {}
      </script>
      <View>
        <LoadingScreen variant="cards" testID="shared-loading" />
        <EmptyStateCard symbol="heart" title="Nothing saved" description="Save places to find them fast." actionLabel="Browse" testID="shared-empty" @action="onTap()" />
        <SocialAuthButton provider="apple" label="Continue with Apple" testID="shared-apple" @press="onTap()" />
        <SocialAuthButton provider="google" label="Continue with Google" testID="shared-google" @press="onTap()" />
        <BuyerReferrals />
        <ActiveOrderBanner eyebrow="Active order" title="Nonna Pia" subtitle="On the way" testID="shared-order" @open="onTap()" />
        <SocialProofPill label="Loved by Maya" testID="shared-proof" />
        <LocalsSealBadge label="Recommended by locals" testID="shared-locals" />
        <ReadAloudButton testID="shared-read-aloud" />
      </View>
    `, join(ROOT, 'resources/native/_SharedCheck.stx'), { root: ROOT, componentsDir: COMPONENTS_DIR })

    const unexpectedDiagnostics = nativeCompiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
    expect(unexpectedDiagnostics).toEqual([])

    const serialized = JSON.stringify(nativeCompiled.document)
    expect(serialized).toContain('native-referrals-toggle')
    expect(serialized).toContain('shared-loading')
    expect(serialized).toContain('shared-empty')
    expect(serialized).toContain('shared-apple')
    expect(serialized).toContain('shared-google')
    expect(serialized).toContain('shared-order')
    expect(serialized).toContain('shared-proof')
    expect(serialized).toContain('shared-locals')
    expect(serialized).toContain('checkmark.seal.fill')
    expect(serialized).toContain('shared-read-aloud')
    expect(serialized).toContain('speaker.wave.2.fill')
    expect(serialized).toContain('apple.logo')
    expect(serialized).toContain('bicycle')
  }, 15_000)
})
