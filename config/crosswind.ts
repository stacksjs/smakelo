import type { CrosswindOptions } from '@cwcss/crosswind'
import type { ThemeRoleOverrides } from '@stacksjs/stx/theme-tokens'

/**
 * Tipami's role tokens, read by STX on both web and native iOS/Android screens.
 *
 * Neutral surfaces and a soft black for text, so the only colour on a screen
 * is the photographs, the tangerine and the teal. Three rules the roles carry:
 *
 *   - A main button is `inverse` (ink in light, near-white in dark), never the
 *     accent: white on tangerine cannot reach a readable contrast.
 *   - `accent` is tangerine deep enough to be text; `accent-solid` is the
 *     brighter one a tile, a switch or a heart is filled with.
 *   - `info` is teal, for facts: a rating, a time, "open now", a text link.
 *
 * The web storefront declares the same palette as CSS variables in
 * resources/partials/head.stx. Its page is white; a phone's is the cool grey a
 * grouped list sits on, with white cards.
 */
const theme: ThemeRoleOverrides = {
  roles: {
    'fg': { light: '#1c1c1e', dark: '#f5f5f6' },
    'fg-strong': { light: '#2c2c2e', dark: '#e8e8ea' },
    'fg-muted': { light: '#5f5f66', dark: '#b4b4bc' },
    'fg-soft': { light: '#6b6b73', dark: '#a3a3ab' },
    'fg-subtle': { light: '#8e8e96', dark: '#77777f' },

    'page': { light: '#f5f5f7', dark: '#161617' },
    'surface': { light: '#ffffff', dark: '#202022' },
    'surface-raised': { light: '#f1f1f3', dark: '#2a2a2d' },
    'surface-sunken': { light: '#ececef', dark: '#2a2a2d' },
    'panel': { light: '#ffffff', dark: '#202022' },
    'content': { light: '#f5f5f7', dark: '#161617' },
    'field': { light: '#ffffff', dark: '#262628' },
    'surface-hover': { light: '#f7f7f9', dark: '#28282b' },
    'surface-raised-hover': { light: '#e9e9ec', dark: '#333336' },
    'surface-sunken-hover': { light: '#e3e3e7', dark: '#333336' },
    'field-hover': { light: '#fafafb', dark: '#2e2e31' },

    'line': { light: '#e6e6ea', dark: '#2f2f33' },
    'line-strong': { light: '#d6d6dc', dark: '#45454a' },
    'line-hover': { light: '#b9b9c1', dark: '#5c5c63' },

    'link': { light: '#0b8478', dark: '#5fd6ca' },
    'link-hover': { light: '#086b61', dark: '#86e2d9' },
    'inverse': { light: '#1c1c1e', dark: '#f5f5f6' },
    'inverse-ink': { light: '#ffffff', dark: '#1c1c1e' },

    'accent': { light: '#c8400b', dark: '#ff8a63' },
    'info': { light: '#0b8478', dark: '#5fd6ca' },
    'danger': { light: '#b91c1c', dark: '#f87171' },
    'success': { light: '#0d8055', dark: '#34d399' },
    'warning': { light: '#b45309', dark: '#fbbf24' },
    'secondary': { light: '#5f5f66', dark: '#d4d4d8' },

    'accent-solid': { light: '#fa5f2c', dark: '#ff7447' },
    'info-solid': { light: '#2ec4b6', dark: '#2ec4b6' },
    'danger-solid': { light: '#dc2626', dark: '#ef4444' },
    'success-solid': { light: '#0d8055', dark: '#10b981' },
    'warning-solid': { light: '#d97706', dark: '#f59e0b' },
    'secondary-solid': { light: '#2c2c2e', dark: '#3a3a3d' },
    'accent-solid-hover': { light: '#e8501f', dark: '#ff8a63' },
    'info-solid-hover': { light: '#25a99d', dark: '#4fd3c6' },
    'danger-solid-hover': { light: '#b91c1c', dark: '#dc2626' },
    'success-solid-hover': { light: '#0a6b47', dark: '#059669' },
    'warning-solid-hover': { light: '#b45309', dark: '#d97706' },
    'secondary-solid-hover': { light: '#1c1c1e', dark: '#4a4a4e' },

    'accent-ink': { light: '#ffffff', dark: '#1c1c1e' },
    'info-ink': { light: '#06302c', dark: '#06302c' },
    'danger-ink': { light: '#ffffff', dark: '#ffffff' },
    'success-ink': { light: '#ffffff', dark: '#06281b' },
    'warning-ink': { light: '#ffffff', dark: '#1c1c1e' },
    'secondary-ink': { light: '#ffffff', dark: '#f5f5f6' },

    'accent-soft': { light: '#fff0ea', dark: '#3a221a' },
    'accent-soft-ink': { light: '#c8400b', dark: '#ff8a63' },
    'info-soft': { light: '#e2f6f3', dark: '#17302d' },
    'info-soft-ink': { light: '#08695f', dark: '#5fd6ca' },
    'danger-soft': { light: '#fee2e2', dark: '#3b1518' },
    'danger-soft-ink': { light: '#991b1b', dark: '#fca5a5' },
    'success-soft': { light: '#dcf2e7', dark: '#122c21' },
    'success-soft-ink': { light: '#0d8055', dark: '#6ee7b7' },
    'warning-soft': { light: '#fef3c7', dark: '#33250e' },
    'warning-soft-ink': { light: '#92400e', dark: '#fcd34d' },
    'secondary-soft': { light: '#f1f1f3', dark: '#2a2a2d' },
    'secondary-soft-ink': { light: '#5f5f66', dark: '#d4d4d8' },

    'danger-fg': { light: '#991b1b', dark: '#fecaca' },
    'danger-fg-subtle': { light: '#fca5a5', dark: '#ef4444' },
    'danger-line': { light: '#fca5a5', dark: '#b91c1c' },
    'danger-focus': { light: '#dc2626', dark: '#f87171' },
  },
  shapes: { control: '14px', panel: '22px' },
}

export default {
  ...theme,
  content: [
    './resources/views/**/*.{stx,html}',
    './resources/native/**/*.{stx,html}',
    './resources/**/*.{stx,html}',
    './storage/framework/defaults/resources/views/**/*.{stx,html}',
    './storage/framework/defaults/resources/components/**/*.{stx,html}',
    './storage/framework/core/error-handling/src/views/**/*.{stx,html}',
  ],
  minify: false,
} satisfies CrosswindOptions & ThemeRoleOverrides
