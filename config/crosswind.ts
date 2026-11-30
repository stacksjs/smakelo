import type { CrosswindOptions } from '@cwcss/crosswind'
import type { ThemeRoleOverrides } from '@stacksjs/stx/theme-tokens'

/**
 * Tipami's role tokens, read by STX on both web and native iOS/Android screens.
 * Warm stone paper and espresso-obsidian surfaces paired with burnt-terracotta
 * action accents and emerald rating tokens.
 */
const theme: ThemeRoleOverrides = {
  roles: {
    'fg': { light: '#14110f', dark: '#f5f2ef' },
    'fg-strong': { light: '#2c2520', dark: '#e8e2dc' },
    'fg-muted': { light: '#5c534c', dark: '#b8afa7' },
    'fg-soft': { light: '#6f655d', dark: '#a89f97' },
    'fg-subtle': { light: '#8a7f76', dark: '#7c736b' },

    'page': { light: '#faf9f7', dark: '#0c0b0a' },
    'surface': { light: '#ffffff', dark: '#171513' },
    'surface-raised': { light: '#f3eee6', dark: '#241e19' },
    'surface-sunken': { light: '#efe9e0', dark: '#211d1a' },
    'panel': { light: '#ffffff', dark: '#171513' },
    'content': { light: '#faf9f7', dark: '#0c0b0a' },
    'field': { light: '#ffffff', dark: '#1f1c19' },
    'surface-hover': { light: '#f6f2ec', dark: '#241f1b' },
    'surface-raised-hover': { light: '#ebe4da', dark: '#2d2620' },
    'surface-sunken-hover': { light: '#e5ddd1', dark: '#2c2622' },
    'field-hover': { light: '#faf8f5', dark: '#292420' },

    'line': { light: '#e6dfd7', dark: '#2b2622' },
    'line-strong': { light: '#d9cec3', dark: '#4e4137' },
    'line-hover': { light: '#c3b5a7', dark: '#6a5a4e' },

    'link': { light: '#ab381c', dark: '#ff956e' },
    'link-hover': { light: '#8e2c15', dark: '#ffb39a' },
    'inverse': { light: '#14110f', dark: '#f5f2ef' },
    'inverse-ink': { light: '#ffffff', dark: '#14110f' },

    'accent': { light: '#ab381c', dark: '#ff956e' },
    'info': { light: '#2f6f6b', dark: '#7fc9c2' },
    'danger': { light: '#b91c1c', dark: '#f87171' },
    'success': { light: '#0d8055', dark: '#34d399' },
    'warning': { light: '#b45309', dark: '#fbbf24' },
    'secondary': { light: '#5c534c', dark: '#d6cdc5' },

    'accent-solid': { light: '#ab381c', dark: '#ff956e' },
    'info-solid': { light: '#2f6f6b', dark: '#2f6f6b' },
    'danger-solid': { light: '#dc2626', dark: '#ef4444' },
    'success-solid': { light: '#0d8055', dark: '#10b981' },
    'warning-solid': { light: '#d97706', dark: '#f59e0b' },
    'secondary-solid': { light: '#2c2520', dark: '#3a332d' },
    'accent-solid-hover': { light: '#8e2c15', dark: '#ffb39a' },
    'info-solid-hover': { light: '#245855', dark: '#3b8883' },
    'danger-solid-hover': { light: '#b91c1c', dark: '#dc2626' },
    'success-solid-hover': { light: '#0a6b47', dark: '#059669' },
    'warning-solid-hover': { light: '#b45309', dark: '#d97706' },
    'secondary-solid-hover': { light: '#14110f', dark: '#4c433c' },

    'accent-ink': { light: '#ffffff', dark: '#28130b' },
    'info-ink': { light: '#ffffff', dark: '#ffffff' },
    'danger-ink': { light: '#ffffff', dark: '#ffffff' },
    'success-ink': { light: '#ffffff', dark: '#06281b' },
    'warning-ink': { light: '#ffffff', dark: '#14110f' },
    'secondary-ink': { light: '#ffffff', dark: '#f5f2ef' },

    'accent-soft': { light: '#fbe9df', dark: '#331d15' },
    'accent-soft-ink': { light: '#ab381c', dark: '#ff956e' },
    'info-soft': { light: '#e2f0ee', dark: '#152a28' },
    'info-soft-ink': { light: '#2f6f6b', dark: '#7fc9c2' },
    'danger-soft': { light: '#fee2e2', dark: '#3b1518' },
    'danger-soft-ink': { light: '#991b1b', dark: '#fca5a5' },
    'success-soft': { light: '#dcf2e7', dark: '#122c21' },
    'success-soft-ink': { light: '#0d8055', dark: '#6ee7b7' },
    'warning-soft': { light: '#fef3c7', dark: '#33250e' },
    'warning-soft-ink': { light: '#92400e', dark: '#fcd34d' },
    'secondary-soft': { light: '#f3eee6', dark: '#241e19' },
    'secondary-soft-ink': { light: '#5c534c', dark: '#d6cdc5' },

    'danger-fg': { light: '#991b1b', dark: '#fecaca' },
    'danger-fg-subtle': { light: '#fca5a5', dark: '#ef4444' },
    'danger-line': { light: '#fca5a5', dark: '#b91c1c' },
    'danger-focus': { light: '#dc2626', dark: '#f87171' },
  },
  shapes: { control: '12px', panel: '18px' },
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
