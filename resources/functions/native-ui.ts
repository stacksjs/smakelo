import { nativeUi as grouped } from '@stacksjs/stx/native/ui'

/**
 * Tipami's native UI style tokens for STX screens rendered by Craft on iOS and Android.
 * Built on @stacksjs/stx/native/ui role classes so light and dark themes follow
 * config/crosswind.ts automatically.
 */
export const nativeUi = {
  ...grouped,
  action: `${grouped.primaryButton} ${grouped.primaryButtonText}`,
  actionText: grouped.primaryButtonText,
  secondary: `${grouped.secondaryButton} ${grouped.secondaryButtonText}`,
  secondaryText: grouped.secondaryButtonText,
  floating: `${grouped.floatingButton} ${grouped.secondaryButtonText}`,
  danger: `text-[15px] ${grouped.destructive}`,
  chip: 'px-3.5 py-2 rounded-full bg-panel border border-line text-[14px] font-semibold text-fg',
  chipActive: 'px-3.5 py-2 rounded-full bg-accent-soft border border-accent text-[14px] font-semibold text-accent',
  pill: 'px-3 py-1.5 rounded-full bg-surface-raised text-[13px] font-semibold text-fg',
  pillAccent: 'px-3 py-1.5 rounded-full bg-accent-soft text-[13px] font-semibold text-accent',
  ratingBadge: 'px-2 py-1 rounded-[8px] bg-success-soft text-[12px] font-bold text-success',
  openBadge: 'text-[13px] font-semibold text-success',
  closedBadge: 'text-[13px] font-medium text-fg-soft',
  listingCard: 'mx-4 overflow-hidden rounded-panel bg-panel border border-line',
  sectionHeader: 'mx-4 mt-6 mb-2.5 text-[20px] font-bold text-fg',
  sectionCaption: 'mx-4 mb-2 text-[13px] text-fg-soft',
  searchRow: 'flex-row items-center gap-2.5 mt-3 mx-4 px-4 py-3.5 bg-panel border border-line rounded-panel',
  avatar: 'items-center justify-center h-14 w-14 rounded-full bg-accent-soft',
  avatarText: 'text-[20px] font-bold text-accent',
  skeleton: 'rounded-[10px] bg-surface-sunken',
  skeletonPill: 'rounded-full bg-surface-sunken',
  skeletonCard: 'mx-4 overflow-hidden rounded-panel bg-panel border border-line',
  emptyIconWrap: 'items-center justify-center h-14 w-14 rounded-full bg-surface-sunken',
  iconTileAccent: 'items-center justify-center h-[29px] w-[29px] rounded-[7px] bg-accent-solid',
  iconTileSuccess: 'items-center justify-center h-[29px] w-[29px] rounded-[7px] bg-success-solid',
  iconTileMuted: 'items-center justify-center h-[29px] w-[29px] rounded-[7px] bg-surface-sunken',
  socialApple: 'flex-row items-center justify-center gap-2.5 min-h-[50px] px-4 rounded-control bg-fg',
  socialAppleText: 'text-[16px] font-semibold text-page',
  socialGoogle: 'flex-row items-center justify-center gap-2.5 min-h-[50px] px-4 rounded-control bg-panel border border-line',
  socialGoogleText: 'text-[16px] font-semibold text-fg',
} as const
