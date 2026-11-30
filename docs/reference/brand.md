# Brand

Tipami is a tip from a friend ("tip" and "ami"): somebody who knows a place and tells you. The brand has one line, one mark, one brand colour and one colour with a meaning.

## The line

**I know a place.**

It is what a friend says, and it is the headline of the home page and the link preview. What follows it always names three things in this order: restaurants, cafés and farms. Farms are named every time, because they are what no other food app has.

## The mark

![The Tipami mark](/images/tipami.svg)

A map pin with a sprout growing in it: a place somebody tipped you off to, and where its food comes from. It is one shape cut from one colour.

| File | Use |
|---|---|
| `public/images/logos/tipami.svg` | The mark on its clay tile. The browser tab, the header and footer, the splash screen, link previews |
| `public/images/logos/tipami-mark.svg` | The pin alone, in clay. On paper, in print, anywhere the tile would be a box inside a box |
| `public/images/logos/tipami-app.svg` | Full bleed, for the stores. The phone cuts its own corners |
| `public/images/logos/tipami-app.png` | 1024 px, rendered from the file above. The App Store and Play icon |
| `public/apple-touch-icon.png` | 180 px, the same artwork. The icon when the site is added to a home screen |

The two PNG files are generated. After changing the artwork run:

```bash
bun run build:mobile-assets
```

A test fails if the three SVG files stop carrying the same shape, or if a PNG is not what the artwork renders to.

Rules for the mark:

- Clay on paper, white on clay, or paper on ink. No other colours, no outline, no shadow drawn into it.
- Leave at least a quarter of its width clear on every side.
- Not smaller than 16 px. Below 24 px the sprout closes up and it reads as a pin, which is fine.
- Never beside another pin icon. The header used to show a stock location icon in a circle; that is what this replaced.

The name is set in Geist ExtraBold with tight tracking (`-0.045em`), capital T, beside the mark. There is no drawn wordmark.

## Colour

| Token | Light | Dark | Meaning |
|---|---|---|---|
| `--action` | `#ab381c` | `#ff956e` | Clay. The brand, and the only colour a button is |
| `--accent` | `#d1541f` | `#f0854f` | Clay, a step brighter, for links and small marks on paper |
| `--paper` | `#faf9f7` | `#0c0b0a` | The page |
| `--ink` | `#14110f` | `#f5f2ef` | Text |
| `--field` | `#3d6b33` | `#9fc98c` | Field green. It came from a grower |

Field green is not a second accent. It is used for one meaning: a farm, a farm box, the leaf beside either. It marks the "Farms" link in the navigation, the "From the farm" shortcut on the home page, the Farms category tile and the farm panel. A button is never green.

## Type

Geist for everything, loaded once in `resources/partials/head.stx`. Headlines are 750 to 800 weight with tight tracking; body copy is 400. Emphasis is a heavier weight of Geist, never another typeface.

## Link previews

A Tipami link pasted into a chat shows the brand card: the mark, the line, and "Restaurants, cafés and farms near you". It is drawn by the framework from `config/images.ts`:

```bash
./buddy generate:og
```

The cards land in `public/social/` and every page points at `og.jpg` from its `<head>`. A page names itself in the preview's title and description; the picture is the brand's.

## Voice

Plain, specific and a little dry. Say what a thing is and what it costs. A farm an hour away is described as an hour away. No exclamation marks outside an order's status, no dashes used as punctuation flourishes, and no claims the listing data cannot back.
