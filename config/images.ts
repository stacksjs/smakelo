import type { ImagesConfig } from '@stacksjs/types'

/**
 * **Images Configuration**
 *
 * Generated imagery — the social cards link previews show, the App Store
 * screenshot set, and the platform icon sets — is declared here and built by
 * `buddy generate:images`. Because Stacks is fully-typed, you may hover any of
 * the options below and the definitions will be provided. In case you have any
 * questions, feel free to reach out via Discord or GitHub Discussions.
 *
 * Every generator is off until you fill it in: each one needs an asset the
 * framework cannot invent — a TrueType face, a product capture, a square
 * source icon.
 */
export default {
  // Geist, the face the site is set in, as files the generator can read.
  fonts: {
    title: '@expo-google-fonts/geist/600SemiBold/Geist_600SemiBold.ttf',
    body: '@expo-google-fonts/geist/500Medium/Geist_500Medium.ttf',
  },

  // The site's own paper, ink and tangerine (resources/partials/head.stx), with
  // the teal and peach wash of its home page, so a link preview looks like the
  // page it opens. See docs/reference/brand.md.
  background: {
    color: '#ffffff',
    glows: [
      { x: 0.94, y: 0.04, radius: 0.6, color: '#fa5f2c26' },
      { x: 0.04, y: 0.98, radius: 0.55, color: '#2ec4b62e' },
    ],
  },
  color: '#1c1c1e',
  mutedColor: '#6b6b73',
  accent: '#fa5f2c',
  brand: 'Tipami',
  // The tile carries its own tangerine, so it needs no plate drawn behind it.
  mark: 'public/images/logos/tipami.svg',
  markPlate: false,

  // What a Tipami link looks like in a chat, which is where most of them are
  // read: "send someone a good find" is half of what this site is for.
  social: {
    enabled: true,
    outputDir: 'public/social',
    publicPath: '/social',
    // `og` is the wide card. `square` is for the apps that reserve a taller
    // slot and would letterbox the wide one into it.
    presets: ['og', 'square'],
    format: 'jpeg',
    quality: 88,
    // Seen at a third of this size in a thread: few words, set large.
    text: { titleSize: 104, subtitleSize: 40, eyebrowSize: 30 },
    pages: [
      {
        path: '/',
        eyebrow: 'Restaurants, cafés and farms near you',
        title: 'I know a place.',
        subtitle: 'Order in, pick up, or take a weekly box straight from the grower.',
      },
      {
        path: '/discover',
        eyebrow: 'Local food discovery',
        title: 'Find tonight’s table.',
        subtitle: 'Search by dish, dietary tag, open-now clock, and neighborhood map.',
      },
      {
        path: '/community',
        eyebrow: 'Tipami Community',
        title: 'People who eat here.',
        subtitle: 'Follow local tasters, save curated neighborhood lists, and read real reviews.',
      },
      {
        path: '/partner',
        eyebrow: 'Zero-commission local marketplace',
        title: 'Keep your regulars.',
        subtitle: 'Direct delivery, pickup, table QR tabs, and instant Stripe Connect payouts.',
      },
      {
        path: '/home-kitchens',
        eyebrow: 'Neighborhood Home Kitchens',
        title: 'Cooked down the block.',
        subtitle: 'Small-batch neighborhood meals with privacy-first pickup windows.',
      },
      {
        path: '/shares',
        eyebrow: 'Seasonal Farm Shares',
        title: 'Fresh from the grower.',
        subtitle: 'Weekly local harvest boxes with pause, resume, and neighborhood drop-offs.',
      },
    ],
  },

  appStore: {
    enabled: false,
    outputDir: 'resources/app-store/screenshots',
    displays: ['APP_IPHONE_67', 'APP_IPAD_PRO_3GEN_129', 'APP_DESKTOP'],
    // Each slide is one claim about the product. `capture` is a raw screenshot
    // of the app — no frame, no caption; the framing happens for you.
    // slides: [
    //   { capture: 'dist/captures/home.png', headline: 'What it does.', subheadline: 'Why that matters.' },
    // ],
  },

  appIcons: {
    enabled: false,
    // source: 'resources/icon.png',
    outputDir: 'resources/app-icons',
    platforms: ['ios', 'macos'],
    favicon: false,
    faviconDir: 'public',
  },
} satisfies ImagesConfig
