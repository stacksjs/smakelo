import type { CloudConfig } from '@stacksjs/types'
import type { CloudConfig as TsCloudConfig } from '@stacksjs/ts-cloud'
import { env } from '@stacksjs/env'
import { dashboardDomain, dashboardOrigin } from './dashboard'

// The slug and database path identify the deployed tenant and its existing data.
const APP_SLUG = 'smakelo'
const LEGACY_DOMAIN = 'smakelo.stacksjs.com'
const TIPAMI_DOMAIN = 'tipami.org'
const APP_DOMAIN = env.APP_DOMAIN || TIPAMI_DOMAIN
const APP_ORIGIN = `https://${APP_DOMAIN}`
const frontendPort = 3210
const dashboardApiPort = 3228
const dashboardEnv = {
  HOST: '127.0.0.1',
  APP_ENV: 'production',
  NODE_ENV: 'production',
  APP_NAME: 'Tipami',
  APP_URL: dashboardOrigin,
  APP_KEY: env.APP_KEY || '',
  DB_CONNECTION: 'sqlite',
  DB_DATABASE: '/var/lib/smakelo/smakelo.sqlite',
  DB_DATABASE_PATH: '/var/lib/smakelo/smakelo.sqlite',
  STACKS_DEFAULT_ROUTES: 'auth,dashboard',
}

/**
 * Cloud configuration.
 *
 * A TENANT on the shared Hetzner box the `stacks` project owns
 * (`cloud.attachTo`), not a box of its own. Two rules follow, and both have
 * caused outages here before:
 *
 *   1. `project.slug` names the files this deploy OWNS on the box:
 *      `/etc/rpx/sites.d/<slug>.json` and `rpx-cert-renew-<slug>.*`. The
 *      fragment is replaced wholesale, so a slug colliding with another tenant
 *      - or with `stacks` itself - deletes that tenant's routes.
 *   2. Ports must be clear of every other tenant. 3210/3218 came from a live
 *      `ss -lntp` on the box, where everything from 3000 to 3201 was already
 *      taken. Reading another tenant's config file instead is how two services
 *      end up quietly bound to one port.
 */
export const tsCloud: TsCloudConfig = {
  project: {
    name: APP_SLUG,
    slug: APP_SLUG,
    region: 'us-east-1',
  },

  stateDir: 'storage/cloud',

  cloud: {
    provider: 'hetzner',
    // Join the box the `stacks` project provisions instead of creating one.
    attachTo: 'stacks',
  },

  mode: 'server',

  environments: {
    production: {
      type: 'production',
      deployBranch: 'main',
      region: 'us-east-1',
      variables: {
        APP_ENV: 'production',
        NODE_ENV: 'production',
        LOG_LEVEL: 'info',
      },
    },
  },

  infrastructure: {
    dns: {
      provider: APP_DOMAIN === LEGACY_DOMAIN ? 'cloudflare' : 'porkbun',
      domain: APP_DOMAIN === LEGACY_DOMAIN ? 'stacksjs.com' : APP_DOMAIN,
    },

    compute: {
      instances: 1,
      size: 'small',
      disk: {
        size: 20,
        type: 'ssd',
        encrypted: true,
      },
      webServer: 'rpx',
      proxy: {
        engine: 'rpx',
        // Emits this tenant's own cert units rather than sitting on the box's
        // fallback certificate.
        onDemandTls: true,
      },
    },
  },

  sites: {
    /**
     * Password-protected BunPress documentation, served at https://tipami.org/docs.
     *
     * Listed before `main` so rpx matches the longer `/docs` prefix first.
     * `auth` enforces HTTP Basic auth at the rpx gateway (identical to nginx
     * htpasswd) using DOCS_AUTH_USER / DOCS_AUTH_PASSWORD from the environment.
     */
    docs: {
      deploy: 'server',
      root: './dist/docs/.bunpress',
      inheritEnv: false,
      path: '/docs',
      domain: APP_DOMAIN,
      build: 'bun run buddy build:docs && test -d dist/docs/.bunpress',
      pathRewriteStyle: 'directory',
      ...(process.env.DOCS_AUTH_USER && process.env.DOCS_AUTH_PASSWORD
        ? {
            auth: {
              username: process.env.DOCS_AUTH_USER,
              password: process.env.DOCS_AUTH_PASSWORD,
              realm: 'Tipami Documentation',
            },
          }
        : {}),
    },

    /**
     * The stx app server.
     *
     * Apply committed migrations to the shared SQLite database and seed only
     * on first initialization. Orders, claims, saved places, and table QR
     * codes remain in the shared database across application builds.
     */
    main: {
      root: '.',
      path: '/',
      domain: APP_DOMAIN,
      start: 'bun node_modules/@stacksjs/buddy/dist/serve-entry.js',
      port: frontendPort,
      scheduler: true,
      queues: [{ queue: 'delivery-offers' }, { queue: 'delivery-refunds' }, { queue: 'dine-refunds' }, { queue: 'order-activity' }, { queue: 'merchant-transfers' }],
      preStart: [
        'bun install --frozen-lockfile',
        'mkdir -p /var/lib/smakelo',
        'mkdir -p /var/lib/smakelo/uploads',
        'bun node_modules/@stacksjs/buddy/dist/cli.js migrate --no-generate',
        'bun node_modules/@stacksjs/buddy/dist/cli.js seed:demo --if-empty',
        /*
         * No static build here, deliberately.
         *
         * This used to run `stx build --pages resources/views --out dist`, on
         * the stated grounds that "the production server serves what the build
         * produced". It does not. `buddy serve` starts the stx views server,
         * which renders `resources/views` per request - checked by asking a
         * local production server for a page that was not in `dist` at all and
         * getting it, in the right language, with its prices in euros.
         *
         * Rendering per request is also the only thing that can work here: the
         * locale comes from the URL, the cookie or the Accept-Language header,
         * the region comes from the query string, and the contents come from a
         * database shared by releases. A static snapshot
         * is one language, one region and one moment.
         *
         * `bunx --bun @stacksjs/stx build --out dist` still works - it is what
         * `buddy preview` serves - and it is a local tool, not a deploy step.
         */
      ],
      env: {
        HOST: '127.0.0.1',
        APP_ENV: 'production',
        NODE_ENV: 'production',
        APP_NAME: 'Tipami',
        APP_URL: APP_ORIGIN,
        APP_KEY: env.APP_KEY || '',
        PORT_API: '3218',
        QUEUE_DRIVER: 'database',
        API_URL: 'http://127.0.0.1:3218',
        // Storefront authentication, including configured social providers.
        // Naming a bundle narrows the surface: without it an app also mounts
        // the dashboard storefront, reviews, AI and voice routes it never uses.
        STACKS_DEFAULT_ROUTES: 'auth,social',
        DB_CONNECTION: 'sqlite',
        /*
         * Both names, on purpose. The app reads DB_DATABASE_PATH for sqlite;
         * ts-cloud's pre-flight looks for DB_DATABASE and warned on every
         * deploy that it could not tell where the database lived, which is the
         * kind of warning that trains you to ignore warnings. The path is
         * outside the release directory either way, so a deploy never
         * discards it.
         */
        DB_DATABASE: '/var/lib/smakelo/smakelo.sqlite',
        DB_DATABASE_PATH: '/var/lib/smakelo/smakelo.sqlite',
        /*
         * Where uploaded photographs are kept (config/filesystems.ts). Beside
         * the database and for the same reason: a release directory is thrown
         * away by the next deploy, and a buyer's picture of their door should
         * not go with it.
         */
        STORAGE_ROOT: '/var/lib/smakelo/uploads',
      },
    },

    // People type it. A redirect rather than a second copy, so one host stays
    // canonical.
    wwwMain: {
      domain: `www.${APP_DOMAIN}`,
      redirect: APP_ORIGIN,
    },
    ...(APP_DOMAIN === LEGACY_DOMAIN ? {
      // Let Buddy provision the new host and its certificate before the cutover.
      tipamiMain: { domain: TIPAMI_DOMAIN, proxyTo: `127.0.0.1:${frontendPort}` },
      tipamiWww: { domain: `www.${TIPAMI_DOMAIN}`, redirect: `https://${TIPAMI_DOMAIN}` },
    } : {
      legacyMain: { domain: LEGACY_DOMAIN, redirect: APP_ORIGIN },
      legacyWww: { domain: `www.${LEGACY_DOMAIN}`, redirect: APP_ORIGIN },
    }),

    // API (bun-router). Deliberately no `domain`/`path`: the rpx gateway skips
    // domain-less sites, so this stays loopback-only and is reached only
    // through the app's same-origin /api proxy.
    api: {
      root: '.',
      start: 'bun node_modules/@stacksjs/actions/dist/serve/api.js',
      port: 3218,
      preStart: ['bun install --frozen-lockfile', 'mkdir -p /var/lib/smakelo/uploads'],
      env: {
        HOST: '127.0.0.1',
        APP_ENV: 'production',
        NODE_ENV: 'production',
        APP_NAME: 'Tipami',
        APP_URL: APP_ORIGIN,
        APP_KEY: env.APP_KEY || '',
        // Storefront authentication, including configured social providers.
        // Naming a bundle narrows the surface: without it an app also mounts
        // the dashboard storefront, reviews, AI and voice routes it never uses.
        STACKS_DEFAULT_ROUTES: 'auth,social',
        DB_CONNECTION: 'sqlite',
        /*
         * Both names, on purpose. The app reads DB_DATABASE_PATH for sqlite;
         * ts-cloud's pre-flight looks for DB_DATABASE and warned on every
         * deploy that it could not tell where the database lived, which is the
         * kind of warning that trains you to ignore warnings. The path is
         * outside the release directory either way, so a deploy never
         * discards it.
         */
        DB_DATABASE: '/var/lib/smakelo/smakelo.sqlite',
        DB_DATABASE_PATH: '/var/lib/smakelo/smakelo.sqlite',
        /*
         * Where uploaded photographs are kept (config/filesystems.ts). Beside
         * the database and for the same reason: a release directory is thrown
         * away by the next deploy, and a buyer's picture of their door should
         * not go with it.
         */
        STORAGE_ROOT: '/var/lib/smakelo/uploads',
      },
    },

    dashboard: {
      root: '.',
      path: '/',
      domain: dashboardDomain,
      start: 'bun --preload ./scripts/dashboard-serve-options.ts node_modules/@stacksjs/actions/dist/serve/dashboard.js',
      port: 3220,
      preStart: ['bun install --frozen-lockfile'],
      env: {
        ...dashboardEnv,
        API_URL: `http://127.0.0.1:${dashboardApiPort}`,
      },
    },

    // The dashboard bundle belongs to the operator host. Its API shares
    // Tipami's live database and the framework checks the admin role.
    'dashboard-api': {
      root: '.',
      start: 'bun node_modules/@stacksjs/actions/dist/serve/api.js',
      port: dashboardApiPort,
      preStart: ['bun install --frozen-lockfile'],
      env: dashboardEnv,
    },
  },
}

const config: CloudConfig = {}

export default config
