import type { BunPressOptions } from '@stacksjs/bunpress'

const config: BunPressOptions = {
  verbose: false,
  title: 'Tipami Documentation',
  basePath: '/docs',
  docsDir: './docs',
  outDir: './dist/docs',

  head: [
    ['link', { rel: 'icon', href: '/images/tipami.svg', type: 'image/svg+xml' }],
    ['meta', { name: 'robots', content: 'noindex, nofollow' }],
  ],

  nav: [
    {
      text: 'Getting Started',
      link: '/getting-started/overview',
    },
    {
      text: 'Features',
      link: '/features/discovery-and-reviews',
    },
    {
      text: 'Apps',
      link: '/apps/web-mobile-desktop',
    },
    {
      text: 'Screens',
      link: '/screens',
    },
    {
      text: 'User Stories',
      link: '/stories/',
    },
    {
      text: 'Reference',
      link: '/reference/api',
    },
    {
      text: 'Live App',
      link: 'https://tipami.org',
    },
  ],

  themeConfig: {
    siteTitle: 'Tipami',
    logo: '/images/tipami.svg',
    colors: {
      primary: '#b3391f',
      secondary: '#932c16',
      accent: '#d04e32',
    },
    footer: {
      message: 'Tipami local food marketplace documentation. Built on Stacks, STX, and Craft.',
      copyright: 'MIT License',
    },
    socialLinks: [
      { icon: 'github', link: 'https://github.com/stacksjs/tipami' },
    ],
  },

  markdown: {
    title: 'Tipami Documentation',
    meta: {
      description: 'Local food discovery, reviews, ordering, live courier tracking, loyalty rewards, dine-in table QR tabs, and farm shares built on Stacks, STX, and Craft.',
      author: 'Tipami',
    },
    syntaxHighlightTheme: 'github-dark',
    toc: {
      enabled: true,
      minDepth: 2,
      maxDepth: 3,
    },
    sidebar: {
      '/': [
        {
          text: 'Getting Started',
          collapsed: false,
          items: [
            { text: 'Overview', link: '/getting-started/overview' },
            { text: 'Local Setup', link: '/getting-started/local-setup' },
            { text: 'Dummy Test Accounts', link: '/getting-started/test-accounts' },
          ],
        },
        {
          text: 'Marketplace Features',
          collapsed: false,
          items: [
            { text: 'Discovery, Waitlist, and Reviews', link: '/features/discovery-and-reviews' },
            { text: 'Ordering, Wallet, and Checkout', link: '/features/ordering-and-checkout' },
            { text: 'Loyalty, Group Orders, and Support', link: '/features/loyalty-groups-and-support' },
            { text: 'Delivery and Live Tracking', link: '/features/delivery-and-tracking' },
            { text: 'Dine-In Tables and Split Check', link: '/features/dine-in-and-tables' },
            { text: 'Farm Shares and Home Kitchens', link: '/features/farm-shares-and-home-kitchens' },
          ],
        },
        {
          text: 'Apps and Portals',
          collapsed: false,
          items: [
            { text: 'Web, Mobile, and Desktop Apps', link: '/apps/web-mobile-desktop' },
            { text: 'Merchant and Courier Portals', link: '/apps/merchant-and-courier-portals' },
            { text: 'Operations and Dashboard', link: '/apps/operations-and-dashboard' },
          ],
        },
        {
          text: 'Visual Walkthroughs',
          collapsed: false,
          items: [
            { text: 'Every Screen (Auto-Captured)', link: '/screens' },
            { text: 'User Stories (Videos and Scenes)', link: '/stories/' },
          ],
        },
        {
          text: 'Architecture',
          collapsed: false,
          items: [
            { text: 'Roles, Teams, and Accounts', link: '/architecture/roles-and-permissions' },
            { text: 'Data Model, Ledger, and Imports', link: '/architecture/data-model-and-ledger' },
          ],
        },
        {
          text: 'Reference',
          collapsed: false,
          items: [
            { text: 'HTTP API Reference', link: '/reference/api' },
            { text: 'CLI Commands and Background Jobs', link: '/reference/cli-and-jobs' },
            { text: 'Deployment, Docs Auth, and Env', link: '/reference/deployment-and-env' },
            { text: 'Brand', link: '/reference/brand' },
          ],
        },
      ],
    },
  },

  sitemap: {
    enabled: true,
    baseUrl: 'https://tipami.org/docs',
  },

  robots: {
    enabled: true,
    rules: [
      {
        userAgent: '*',
        disallow: ['/'],
      },
    ],
  },
}

export default config
