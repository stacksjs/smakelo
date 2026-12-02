# Brand

Tipami is a tip from a friend ("tip" and "ami"): somebody who knows a place and tells you. The brand has one line, one mark, one brand colour and two colours with a meaning.

## The line

**I know a place.**

It is what a friend says, and it is the headline of the home page and the link preview. What follows it always names three things in this order: restaurants, cafés and farms. Farms are named every time, because they are what no other food app has.

## The mark

![The Tipami mark](/images/tipami.svg)

A map pin with a sprout growing in it: a place somebody tipped you off to, and where its food comes from. It is one shape cut from one colour.

| File | Use |
|---|---|
| `public/images/logos/tipami.svg` | The mark on its tangerine tile. The browser tab, the header and footer, the splash screen, link previews |
| `public/images/logos/tipami-mark.svg` | The pin alone, in tangerine. On paper, in print, anywhere the tile would be a box inside a box |
| `public/images/logos/tipami-app.svg` | Full bleed, for the stores. The phone cuts its own corners |
| `public/images/logos/tipami-app.png` | 1024 px, rendered from the file above. The App Store and Play icon |
| `public/apple-touch-icon.png` | 180 px, the same artwork. The icon when the site is added to a home screen |

The two PNG files are generated. After changing the artwork run:

```bash
bun run build:mobile-assets
```

A test fails if the three SVG files stop carrying the same shape, or if a PNG is not what the artwork renders to.

Rules for the mark:

- Tangerine on paper, white on tangerine, or paper on ink. No other colours, no outline, no shadow drawn into it.
- Leave at least a quarter of its width clear on every side.
- Not smaller than 16 px. Below 24 px the sprout closes up and it reads as a pin, which is fine.
- Never beside another pin icon. The header used to show a stock location icon in a circle; that is what this replaced.

The name is set in Geist Bold with tight tracking (`-0.045em`), capital T, beside the mark. There is no drawn wordmark.

## Colour

The surfaces are neutral: white, a cool near-white and a soft black, with nothing tinted in between. The only colour on a screen is the photographs, the tangerine and the teal.

| Token | Light | Dark | Meaning |
|---|---|---|---|
| `--accent` | `#fa5f2c` | `#ff7447` | Tangerine. The brand, and the small marks that lead the eye: the save heart, a switch that is on, an icon on its pale tile |
| `--action` | `#c8400b` | `#ff8a63` | Tangerine, deep enough to be read as text on the page |
| `--info` | `#0b8478` | `#5fd6ca` | Teal. A fact, or a link to more of it: a rating, a time, a distance, "Details" |
| `--info-fill` | `#2ec4b6` | `#2ec4b6` | The brighter teal a star or a status dot is filled with |
| `--paper` | `#ffffff` | `#19191b` | The page |
| `--paper-sunken` | `#f5f5f7` | `#2b2b2f` | A sunken area: the map, a panel, a field at rest |
| `--ink` | `#1c1c1e` | `#f5f5f6` | Text, and every main button |
| `--field` | `#3d6b33` | `#9fc98c` | Field green. It came from a grower |

Three rules follow from the table:

- **A button is ink.** White on tangerine does not reach a readable contrast, so tangerine is never the ground under a label. The main button is `--ink` with the page colour on it, and in the dark it inverts.
- **Selected is an inversion.** A chosen filter, tab, tip or time takes the ink colour and its label goes to paper. One idea, learned once, on the web and in the apps.
- **Tangerine is yours to press, teal is a fact.** A heart, a switch, a count on the Filters button are tangerine. A rating, "open now", a delivery time and a text link are teal.

Field green is not a third accent. It is used for one meaning: a farm, a farm box, the leaf beside either. It marks the "Farms" link in the navigation, the "From the farm" shortcut on the home page, the Farms category tile and the farm panel. A button is never green.

The home page's hero, the newsletter panel and an empty state sit on a wash of the two hues, teal from one corner and tangerine from the other, both very pale (`--wash-teal`, `--wash-peach`).

The native apps read the same palette as role tokens from `config/crosswind.ts`. Their page is the cool grey a grouped list sits on (`#f5f5f7`) with white cards; the web page is white.

## Shape and depth

Controls have a 14 px radius, cards 20 to 24 px, and the large panels of the home page 36 px. Corners are never fully round except on a heart, an avatar-sized disc and a status dot.

There is one light, from above, and it is soft. A control rests on the page (`--shadow-rest`), a card sits on it (`--shadow-card`), and what floats over a map or a photograph floats (`--shadow-float`). A card is told from the page by a hairline and that shadow, not by a second background colour.

## Type

Geist for everything, loaded once in `resources/partials/head.stx`. Headlines are 600 weight with tight tracking; body copy is 400. A heading that names a thing and qualifies it is set in two weights of the same colour, the noun at 600 and the words around it at 300: "**Open** right now", "**283** Results", "**Price** Range". Emphasis is a weight of Geist, never another typeface and never a second colour.

## Link previews

A Tipami link pasted into a chat shows the brand card: the mark, the line, and "Restaurants, cafés and farms near you". It is drawn by the framework from `config/images.ts`:

```bash
./buddy generate:og
```

The cards land in `public/social/` and every page points at `og.jpg` from its `<head>`. A page names itself in the preview's title and description; the picture is the brand's.

## Voice

Plain, specific and a little dry. Say what a thing is and what it costs. A farm an hour away is described as an hour away. No exclamation marks outside an order's status, no dashes used as punctuation flourishes, and no claims the listing data cannot back.
