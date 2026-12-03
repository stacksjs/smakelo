/**
 * The demo's social layer: a few people who eat around, and what they said.
 *
 * Invented people writing about the invented partners only, the same rule as
 * `reviews.ts`, for the same reason: putting words in a stranger's mouth about
 * a real restaurant is not something seed data gets to do. Each taster has an
 * account on `.test` (RFC 2606), so `seed:demo --fresh` removes them with the
 * other demo accounts, and a public profile, so the feed has somewhere to link.
 *
 * Photographs are named by dish and resolved from the app's own image library
 * at seed time, so nothing here points at a file that might not exist.
 */

export interface SocialReview {
  place: string
  rating: number
  title: string
  body: string
  dishes?: string
  /** Dish names; each becomes a photograph from the library. */
  photos?: string[]
  /** How many days before the seed ran it was written, so the feed has a spread. */
  daysAgo: number
}

export interface Taster {
  name: string
  email: string
  city: string
  bio: string
  /** Shows their saved places on their profile. */
  showsSaved?: boolean
  saved?: string[]
  reviews: SocialReview[]
}

export interface SocialList {
  author: string
  title: string
  description: string
  city: string
  items: Array<{ place: string, note: string, dish?: string }>
}

export interface CommunityThread {
  place: string
  asker: string
  question: string
  daysAgo: number
  /** `business: true` is written by the account that runs the place. */
  answers: Array<{ author: string, body: string, business?: boolean }>
}

export const TASTERS: Taster[] = [
  {
    name: 'Maya Okafor',
    email: 'maya@tipami.test',
    city: 'Santa Monica',
    bio: 'Eats late, mostly noodles. Will cross town for a good broth.',
    showsSaved: true,
    saved: ['little-bird-ramen', 'saffron-and-sumac', 'the-salted-anchor'],
    reviews: [
      {
        place: 'little-bird-ramen',
        rating: 5,
        title: 'The paitan is the reason to come',
        body: 'Thick, almost creamy chicken broth that still tastes of chicken rather than salt. Get the thin noodles and the ajitama egg, and sit at the counter if you can.',
        dishes: 'Chicken Paitan, Ajitama egg',
        photos: ['Chicken Paitan Ramen', 'Ramen egg'],
        daysAgo: 1,
      },
      {
        place: 'saffron-and-sumac',
        rating: 4,
        title: 'Order more mezze than you think',
        body: 'The hummus with lamb and pine nuts is the one. Muhammara was sweeter than I like, but the bread comes out hot and keeps coming.',
        dishes: 'Hummus with lamb, Muhammara',
        photos: ['Hummus', 'Flatbread'],
        daysAgo: 6,
      },
      {
        place: 'the-salted-anchor',
        rating: 4,
        title: 'Oysters at the bar, early',
        body: 'Half a dozen with mignonette and a glass of something cold. By eight it is loud enough that you lean in to talk, so go at six.',
        dishes: 'Oysters',
        photos: ['Oysters'],
        daysAgo: 13,
      },
    ],
  },
  {
    name: 'Daniel Reyes',
    email: 'daniel@tipami.test',
    city: 'Venice',
    bio: 'Coffee first, then whatever is nearby. Mostly on a bike.',
    reviews: [
      {
        place: 'ember-coffee-roasters',
        rating: 5,
        title: 'A flat white worth the detour',
        body: 'They roast in the back and it shows. The house blend in a flat white is sweet and round, and they will tell you which single origin is good this week without making a show of it.',
        dishes: 'Flat White',
        photos: ['Flat white coffee'],
        daysAgo: 2,
      },
      {
        place: 'fog-and-filter',
        rating: 4,
        title: 'Good filter, better pastry',
        body: 'The filter changes daily and was bright and clean. The pastry case is what I came back for: the morning bun sells out before ten.',
        dishes: 'Filter, Morning bun',
        photos: ['Pour over coffee', 'Pastry'],
        daysAgo: 9,
      },
      {
        place: 'golden-hour-diner',
        rating: 4,
        title: 'Pancakes that hold up',
        body: 'Blueberry pancakes, two eggs over easy, bottomless coffee. Nothing clever, all of it done properly, and the booth by the window gets the morning sun.',
        dishes: 'Pancakes, Two eggs any way',
        photos: ['Blueberry pancakes'],
        daysAgo: 16,
      },
    ],
  },
  {
    name: 'Priya Natarajan',
    email: 'priya@tipami.test',
    city: 'Los Angeles',
    bio: 'Pasta, wood fire, anything with a good bread program.',
    showsSaved: true,
    saved: ['nonna-pia', 'aster-and-ash'],
    reviews: [
      {
        place: 'nonna-pia',
        rating: 5,
        title: 'Cacio e pepe done right',
        body: 'Glossy, peppery, no clumps. The ragu takes six hours and you can taste every one of them. Small room, so book or come at opening.',
        dishes: 'Cacio e Pepe, Ragu Bolognese',
        photos: ['Cacio e pepe', 'Bolognese pasta', 'Ravioli'],
        daysAgo: 3,
      },
      {
        place: 'aster-and-ash',
        rating: 5,
        title: 'Everything touched by the fire',
        body: 'The flatbread is blistered and chewy, the branzino comes whole and is enough for two. Charred spring onions were the surprise of the night.',
        dishes: 'Wood-fired flatbread, Whole branzino',
        photos: ['Flatbread pizza', 'Grilled fish'],
        daysAgo: 8,
      },
      {
        place: 'marisol-cocina',
        rating: 4,
        title: 'Hongos tacos, no question',
        body: 'Tortillas pressed to order. The mushroom tacos beat the carnitas at our table, which nobody expected. Horchata is made properly.',
        dishes: 'Tacos de hongos, Horchata',
        photos: ['Tacos'],
        daysAgo: 20,
      },
    ],
  },
  {
    name: 'Sam Whitlock',
    email: 'sam@tipami.test',
    city: 'Santa Monica',
    bio: 'Brunch completist. Will wait in line, will report back.',
    reviews: [
      {
        place: 'golden-hour-diner',
        rating: 5,
        title: 'The best plain breakfast around',
        body: 'Eggs, toast, hash browns with a proper crust. They do not rush you out and the coffee is refilled before you notice it is low.',
        dishes: 'Two eggs any way',
        photos: ['Breakfast eggs'],
        daysAgo: 4,
      },
      {
        place: 'little-bird-ramen',
        rating: 4,
        title: 'Quick lunch, very good bowl',
        body: 'In and out in thirty minutes on a weekday. The menma is crunchy and not too sweet. Would like a spicier option.',
        dishes: 'Chicken Paitan',
        daysAgo: 11,
      },
    ],
  },
  {
    name: 'Lena Hoffmann',
    email: 'lena@tipami.test',
    city: 'Wuppertal',
    bio: 'Bergisch born, Italian by appetite. Reviews in German.',
    reviews: [
      {
        place: 'osteria-wupperbogen',
        rating: 5,
        title: 'Vitello tonnato wie in Turin',
        body: 'Hauchdünn, die Sauce cremig und nicht zu fischig. Die Cacio e Pepe danach war sehr gut, die Focaccia kommt warm. Unbedingt reservieren.',
        dishes: 'Vitello Tonnato, Cacio e Pepe',
        photos: ['Vitello tonnato', 'Cacio e pepe'],
        daysAgo: 2,
      },
      {
        place: 'baeckerei-morgenrot',
        rating: 5,
        title: 'Das Sauerteigbrot lohnt den Umweg',
        body: 'Kräftige Kruste, saftige Krume, hält sich vier Tage. Samstags früh kommen, danach sind die Körnerbrötchen weg.',
        dishes: 'Bergisches Sauerteigbrot',
        photos: ['Sourdough bread'],
        daysAgo: 7,
      },
    ],
  },
  {
    name: 'Jonas Becker',
    email: 'jonas@tipami.test',
    city: 'Wuppertal',
    bio: 'Sucht Reibekuchen, findet meistens Kartoffelsuppe.',
    reviews: [
      {
        place: 'zur-schwebenden-laterne',
        rating: 4,
        title: 'Reibekuchen mit Rübenkraut',
        body: 'Knusprig, heiß, genau richtig fettig. Der Sauerbraten war zart, die Soße hätte etwas mehr Säure vertragen. Gemütlicher Raum.',
        dishes: 'Reibekuchen, Rheinischer Sauerbraten',
        photos: ['Potato pancakes'],
        daysAgo: 5,
      },
    ],
  },
]

export const LISTS: SocialList[] = [
  {
    author: 'Maya Okafor',
    title: 'Late noodles on the Westside',
    description: 'Where to go when it is ten at night and only a bowl will do.',
    city: 'Santa Monica',
    items: [
      { place: 'little-bird-ramen', note: 'Counter seats, fast service.', dish: 'Chicken Paitan' },
      { place: 'saffron-and-sumac', note: 'Not noodles, but the mezze count.', dish: 'Hummus with lamb' },
    ],
  },
  {
    author: 'Daniel Reyes',
    title: 'Coffee worth the bike ride',
    description: 'Roasters and cafes I keep going back to.',
    city: 'Venice',
    items: [
      { place: 'ember-coffee-roasters', note: 'Ask what is good this week.', dish: 'Flat White' },
      { place: 'fog-and-filter', note: 'Go before ten for the morning bun.', dish: 'Filter' },
      { place: 'the-slow-pour', note: 'Newspaper on a stick, no laptops.' },
    ],
  },
  {
    author: 'Priya Natarajan',
    title: 'Date night, no fuss',
    description: 'Small rooms, good food, nobody shouting.',
    city: 'Los Angeles',
    items: [
      { place: 'nonna-pia', note: 'Book ahead.', dish: 'Cacio e Pepe' },
      { place: 'aster-and-ash', note: 'Share the branzino.', dish: 'Whole Branzino' },
    ],
  },
]

/** Who follows whom, by name. */
export const FOLLOWS: Array<[string, string]> = [
  ['Daniel Reyes', 'Maya Okafor'],
  ['Priya Natarajan', 'Maya Okafor'],
  ['Sam Whitlock', 'Maya Okafor'],
  ['Maya Okafor', 'Priya Natarajan'],
  ['Sam Whitlock', 'Daniel Reyes'],
  ['Jonas Becker', 'Lena Hoffmann'],
]

/** Business answers are written by the demo account that runs the place (see ACCOUNTS in Seed.ts). */
export const THREADS: CommunityThread[] = [
  {
    place: 'nonna-pia',
    asker: 'Sam Whitlock',
    question: 'Do I need to book for a Friday night, or can we walk in?',
    daysAgo: 3,
    answers: [
      { author: 'Pia Marchetti', body: 'Book if you can, we only have twenty seats. We keep the bar for walk-ins.', business: true },
      { author: 'Priya Natarajan', body: 'We walked in at six on a Friday and got the bar. By seven there was a line.' },
    ],
  },
  {
    place: 'little-bird-ramen',
    asker: 'Daniel Reyes',
    question: 'Is there anything vegetarian, or is every broth chicken?',
    daysAgo: 5,
    answers: [
      { author: 'Maya Okafor', body: 'Every broth I have seen is chicken. Ask though, they were happy to talk about it.' },
    ],
  },
  {
    place: 'marisol-cocina',
    asker: 'Maya Okafor',
    question: 'Is it good for a group of eight?',
    daysAgo: 9,
    answers: [
      { author: 'Dora Ellis', body: 'Yes, call ahead and we will push the back tables together for you.', business: true },
    ],
  },
  {
    place: 'the-salted-anchor',
    asker: 'Priya Natarajan',
    question: 'Are the oysters local or flown in?',
    daysAgo: 12,
    answers: [],
  },
]
