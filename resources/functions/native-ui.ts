import { nativeUi as grouped } from '@stacksjs/stx/native/ui'

/**
 * Tipami's native UI style tokens for STX screens rendered by Craft on iOS and Android.
 * Built on @stacksjs/stx/native/ui role classes so light and dark themes follow
 * config/css.ts automatically.
 *
 * The same three ideas as the web storefront (public/assets/styles/storefront.css):
 *
 *   - A main button is ink (`inverse`), and so is anything selected. Tangerine
 *     is for the small marks that lead the eye: an icon on its pale tile, the
 *     dot on a tab. White on tangerine is not readable, so it is never a label's
 *     ground.
 *   - Teal (`info`) is for facts: a rating, "open now", a time.
 *   - White cards with generous corners on a cool grey page, told apart by a
 *     hairline. Nothing is tinted.
 */
export const nativeUi = {
  ...grouped,

  // Type. Semibold is the heaviest weight a screen uses; emphasis is weight
  // and size, never a second colour.
  heading: 'text-[30px] font-semibold tracking-[-0.03em] text-fg',
  figure: 'text-[22px] font-semibold tracking-[-0.02em] text-fg',

  // Buttons.
  action: 'items-center justify-center min-h-[52px] px-5 rounded-control bg-inverse text-[17px] font-semibold text-inverse-ink',
  actionText: 'text-[17px] font-semibold text-inverse-ink',
  // The box only: its words are a Text with `secondaryText` inside it, because
  // a shared Button colours its own label in the accent and this one is ink.
  secondary: 'items-center justify-center min-h-[48px] px-4 rounded-control bg-panel border border-line',
  secondaryText: 'text-[15px] font-semibold text-fg',
  floating: `${grouped.floatingButton} text-[15px] font-semibold text-fg`,
  danger: `text-[15px] ${grouped.destructive}`,

  // A filter: a white tablet that inverts when it is on. The box and its
  // words are two tokens, set on a Pressable and the Text inside it: a shared
  // Button colours its own label by variant, and an inverted chip needs the
  // label to follow the state.
  chip: 'items-center justify-center min-h-[40px] px-4 rounded-control bg-panel border border-line',
  chipText: 'text-[14px] font-medium text-fg',
  chipActive: 'items-center justify-center min-h-[40px] px-4 rounded-control bg-inverse border border-inverse',
  chipActiveText: 'text-[14px] font-semibold text-inverse-ink',
  pill: 'items-center justify-center min-h-[36px] px-3.5 rounded-[12px] bg-panel border border-line',
  pillText: 'text-[13px] font-medium text-fg',
  pillAccent: 'items-center justify-center min-h-[36px] px-3.5 rounded-[12px] bg-accent-soft border border-accent-soft',
  pillAccentText: 'text-[13px] font-semibold text-accent-soft-ink',

  // A status on a single Text: not pressable, so box and words are one token.
  badge: 'px-2.5 py-1 rounded-[8px] bg-surface-raised text-[12px] font-semibold text-fg-muted',
  badgeAccent: 'px-2.5 py-1 rounded-[8px] bg-accent-soft text-[12px] font-semibold text-accent-soft-ink',

  // Facts about a place.
  ratingBadge: 'px-2 py-1 rounded-[8px] bg-info-soft text-[12px] font-semibold text-info-soft-ink',
  openBadge: 'text-[13px] font-semibold text-info',
  closedBadge: 'text-[13px] font-medium text-fg-soft',

  // Surfaces.
  card: 'mx-4 p-4 rounded-panel bg-panel border border-line',
  group: 'mx-4 overflow-hidden rounded-panel bg-panel border border-line',
  listingCard: 'mx-4 overflow-hidden rounded-[1.5rem] bg-panel border border-line',
  sectionHeader: 'mx-5 mt-8 mb-3 text-[22px] font-semibold tracking-[-0.02em] text-fg',
  sectionCaption: 'mx-5 mb-2 text-[13px] text-fg-soft',
  searchRow: 'flex-row items-center gap-3 mt-4 mx-4 px-4 min-h-[54px] bg-panel border border-line rounded-[1.25rem]',
  input: 'min-h-[48px] px-3.5 rounded-control bg-panel border border-line text-[17px] text-fg',
  textarea: 'min-h-[96px] px-3.5 py-3 rounded-control bg-panel border border-line text-[17px] text-fg',

  // A person, or a business without a logo: a rounded square, not a circle.
  avatar: 'items-center justify-center h-14 w-14 rounded-[1.25rem] bg-accent-soft',
  avatarText: 'text-[20px] font-semibold text-accent-soft-ink',

  // A person in the activity feed: initials on a pale tile. There is no
  // portrait, because nobody uploaded one.
  personMark: 'items-center justify-center h-11 w-11 rounded-[14px] bg-accent-soft',
  personMarkText: 'text-[14px] font-semibold text-accent-soft-ink',

  // Five tiles, teal where the star was given. The same tiles as the web feed.
  starOn: 'items-center justify-center h-7 w-7 rounded-[9px] bg-info-soft',
  starOnText: 'text-[12px] text-info-solid',
  starOff: 'items-center justify-center h-7 w-7 rounded-[9px] bg-surface-raised',
  starOffText: 'text-[12px] text-fg-subtle',

  // A count with its name under it, four across on a profile.
  statTile: 'flex-1 gap-0.5 px-3 py-3 rounded-control bg-panel border border-line',
  statFigure: 'text-[20px] font-semibold tracking-[-0.02em] text-fg',

  // Loading.
  skeleton: 'rounded-[10px] bg-surface-sunken',
  skeletonPill: 'rounded-full bg-surface-sunken',
  skeletonCard: 'mx-4 overflow-hidden rounded-[1.5rem] bg-panel border border-line',
  emptyIconWrap: 'items-center justify-center h-16 w-16 rounded-[1.25rem] bg-accent-soft',

  // An icon on a pale tile of its own colour: tangerine by default, teal for a
  // fact, green for a grower, grey for the plain rows. The glyph that goes
  // with each is named beside it, so a tile and its icon cannot disagree.
  iconTileAccent: 'items-center justify-center h-9 w-9 rounded-[11px] bg-accent-soft',
  iconGlyphAccent: 'h-[18px] w-[18px] text-accent-solid',
  iconTileInfo: 'items-center justify-center h-9 w-9 rounded-[11px] bg-info-soft',
  iconGlyphInfo: 'h-[18px] w-[18px] text-info',
  iconTileSuccess: 'items-center justify-center h-9 w-9 rounded-[11px] bg-success-soft',
  iconGlyphSuccess: 'h-[18px] w-[18px] text-success',
  iconTileMuted: 'items-center justify-center h-9 w-9 rounded-[11px] bg-surface-raised',
  iconGlyphMuted: 'h-[18px] w-[18px] text-fg-muted',

  socialApple: 'flex-row items-center justify-center gap-2.5 min-h-[52px] px-4 rounded-control bg-inverse',
  socialAppleText: 'text-[16px] font-semibold text-inverse-ink',
  socialGoogle: 'flex-row items-center justify-center gap-2.5 min-h-[52px] px-4 rounded-control bg-panel border border-line',
  socialGoogleText: 'text-[16px] font-semibold text-fg',

  // Responsive macOS desktop layout primitives (zero effect on 390px phones;
  // frames wide 1280px windows into web-matching centered columns and multi-column grids).
  desktopWrap: 'w-full md:max-w-[1160px] md:self-center md:px-4',
  desktopNarrow: 'w-full md:max-w-[820px] md:self-center md:px-4',
  desktopGrid2: 'gap-4 md:flex-row md:flex-wrap md:px-4',
  desktopListingCard: 'mx-4 md:mx-0 md:w-[48.5%] overflow-hidden rounded-[1.5rem] bg-panel border border-line',
  desktopCard2: 'mx-4 md:mx-0 md:w-[48.5%] p-4 rounded-panel bg-panel border border-line',
  desktopSplit: 'gap-4 md:flex-row md:items-start',
  desktopMain: 'flex-1',
  desktopAside: 'w-full md:w-[340px]',
} as const
