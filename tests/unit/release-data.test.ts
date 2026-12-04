import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEnv } from '@stacksjs/env'
import { withDisposableDatabase } from '@stacksjs/testing'
import type { OpeningInterval } from '../../app/Actions/Business/hours'
import { openStatus } from '../../app/Actions/Business/hours'
import { downloadEnvironment } from '../../.github/scripts/write-download-env'
import { socialEnvironment } from '../../.github/scripts/write-social-env'
import { tsCloud } from '../../config/cloud'
import { appDownloadUrl } from '../../config/downloads'

test('Pantry, Docker and GitHub Actions use the same Bun release', async () => {
  const [pin, config, dockerfile] = await Promise.all([
    Bun.file('.bun-version').text(),
    Bun.file('deps.yml').text(),
    Bun.file('cloud/Dockerfile').text(),
  ])
  const pantry = Bun.YAML.parse(config) as { dependencies: { bun: string } }

  expect(pantry.dependencies.bun).toBe(pin.trim())
  expect(dockerfile.match(/^ARG BUN_VERSION=(\S+)$/m)?.[1]).toBe(pin.trim())
})

test('Android release builds accept a Play version code without changing iOS', () => {
  function readMobileConfig(versionCode: string | undefined) {
    return Bun.spawnSync([process.execPath, '-e', `
      import mobile from './config/mobile'
      console.log(JSON.stringify({ android: mobile.android.versionCode, ios: mobile.ios }))
    `], { env: { ...process.env, ANDROID_VERSION_CODE: versionCode }, stdout: 'pipe', stderr: 'pipe' })
  }

  const baseline = readMobileConfig(undefined)
  expect(baseline.exitCode).toBe(0)
  const release = readMobileConfig('2100000000')
  expect(release.exitCode).toBe(0)
  expect(JSON.parse(release.stdout.toString())).toEqual({
    android: 2_100_000_000,
    ios: JSON.parse(baseline.stdout.toString()).ios,
  })
  for (const invalidCode of ['0', '09', '2.1', '2100000001']) {
    const invalid = readMobileConfig(invalidCode)
    expect(invalid.exitCode).not.toBe(0)
    expect(invalid.stderr.toString()).toContain('ANDROID_VERSION_CODE must be a positive integer')
  }
})

test('the hosted dashboard keeps framework admin routes on its private API service', () => {
  const { main, api, dashboard, 'dashboard-api': dashboardApi } = tsCloud.sites!
  expect(main?.env?.STACKS_DEFAULT_ROUTES).toBe('auth,social')
  expect(api?.env?.STACKS_DEFAULT_ROUTES).toBe('auth,social')
  expect(dashboard?.start?.endsWith('/serve/dashboard.js')).toBe(true)
  expect(dashboard?.env?.API_URL).toBe(`http://127.0.0.1:${dashboardApi?.port}`)
  expect(dashboardApi?.domain).toBeUndefined()
  expect(dashboardApi?.env?.APP_URL).toBe(`https://${dashboard?.domain}`)
  expect(dashboardApi?.env?.STACKS_DEFAULT_ROUTES).toBe('auth,dashboard')
  expect(dashboardApi?.env?.DB_DATABASE_PATH).toBe(main?.env?.DB_DATABASE_PATH)
  expect(dashboardApi?.env?.HOST).toBe('127.0.0.1')
})

test('public app links are optional, platform specific, and survive the deployment env parser', async () => {
  const ios = 'https://testflight.apple.com/join/fixture'
  const android = 'https://play.google.com/store/apps/details?id=org.tipami.app&ref=$source#install'
  expect(downloadEnvironment({})).toEqual([])
  const dir = await mkdtemp(join(tmpdir(), 'tipami-download-env-'))
  try {
    const file = join(dir, '.env')
    const lines = downloadEnvironment({ IOS_DOWNLOAD_URL: ios, ANDROID_DOWNLOAD_URL: android, DESKTOP_DOWNLOAD_URL: '' })
    await Bun.write(file, `${lines.join('\n')}\n`)
    const parsed = getEnv(undefined, { file, format: 'json' })
    expect(parsed.success).toBe(true)
    expect(JSON.parse(parsed.output!)).toEqual({ IOS_DOWNLOAD_URL: ios, ANDROID_DOWNLOAD_URL: android })
  }
  finally {
    await rm(dir, { recursive: true })
  }
  for (const value of ['javascript:alert(1)', 'http://example.com/app', 'https://tester:password@example.com/app', 'https://example.com/app\nAPP_ENV=local']) {
    expect(appDownloadUrl(value)).toBeUndefined()
    expect(() => downloadEnvironment({ DESKTOP_DOWNLOAD_URL: value })).toThrow('DESKTOP_DOWNLOAD_URL must be a public HTTPS URL')
  }
})

test('deployment accepts only complete OAuth providers and uses the canonical callbacks', () => {
  const source = { APP_DOMAIN: 'tipami.org', GOOGLE_CLIENT_ID: 'fixture.apps.googleusercontent.com' }
  expect(socialEnvironment({ APP_DOMAIN: source.APP_DOMAIN })).toEqual([])
  expect(() => socialEnvironment(source)).toThrow('both Google OAuth secrets')
  expect(() => socialEnvironment({ ...source, GOOGLE_CLIENT_SECRET: 'bad\nAPP_ENV=local' })).toThrow('both Google OAuth secrets')
  expect(socialEnvironment({ ...source, GOOGLE_CLIENT_SECRET: 'fixture-secret' })).toContain(
    'GOOGLE_REDIRECT_URL=https://tipami.org/auth/google/callback',
  )

  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).trim()
  const apple = {
    APP_DOMAIN: source.APP_DOMAIN,
    APPLE_CLIENT_ID: 'org.tipami.fixture',
    APPLE_TEAM_ID: 'FIXTURE001',
    APPLE_KEY_ID: 'FIXTURE002',
    APPLE_PRIVATE_KEY: pem,
  }
  expect(socialEnvironment(apple)).toContain('APPLE_REDIRECT_URL=https://tipami.org/auth/apple/callback')
  expect(socialEnvironment(apple)).toContain(`APPLE_PRIVATE_KEY=${pem.replaceAll('\n', '\\n')}`)
  expect(() => socialEnvironment({ ...apple, APPLE_PRIVATE_KEY: 'invalid' })).toThrow('P-256 .p8')
})

test('production startup initializes empty data and preserves marketplace records on the next release', async () => {
  const dataSteps = tsCloud.sites?.main?.preStart?.filter(step => /\b(?:migrate(?::fresh)?|seed:demo)\b/.test(step)) ?? []

  expect(dataSteps).toHaveLength(2)

  await withDisposableDatabase('sqlite', async ({ path, env }) => {
    if (!path)
      throw new Error('A file-backed disposable database is required.')

    async function runDataStep(step: string): Promise<void> {
      const args = step.split(' ').slice(1)
      const child = Bun.spawn([process.execPath, ...args], {
        env: { ...process.env, ...env, APP_ENV: 'test', DB_DATABASE_PATH: path },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])

      if (status !== 0)
        throw new Error(`${step} failed with exit code ${status}\n${stdout}\n${stderr}`)
    }

    async function startRelease(): Promise<void> {
      for (const step of dataSteps)
        await runDataStep(step)
    }

    await startRelease()

    const before = readMarketplace(path)
    expect(before.orders).toHaveLength(600)
    expect(before.tables.length).toBeGreaterThan(0)

    using database = new Database(path)
    expect(database.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'table_name'").get()).toBeNull()
    expect(database.query("SELECT id FROM businesses WHERE slug IN ('surfside', 'wuppertal-richrather-muhle')").all()).toEqual([])
    expect(database.query("SELECT id FROM businesses WHERE slug = 'plan-check'").get()).toBeNull()
    expect(database.query("SELECT source, source_id, is_partner FROM businesses WHERE slug = 'the-mulberry'").get())
      .toEqual({ source: 'osm', source_id: 'node/8356082493', is_partner: 0 })
    expect(database.query("SELECT id FROM businesses WHERE slug IN ('green-olive', 'cafe-venice')").all()).toEqual([])
    expect(database.query(`
      SELECT slug, source_id, is_partner, COUNT(business_hours.id) AS days
      FROM businesses LEFT JOIN business_hours ON business_hours.business_id = businesses.id
      WHERE slug IN ('bbq-rice-west-la', 'ministry-of-coffee-venice') GROUP BY businesses.id ORDER BY slug
    `).all()).toEqual([
      { slug: 'bbq-rice-west-la', source_id: 'node/5444430428', is_partner: 0, days: 7 },
      { slug: 'ministry-of-coffee-venice', source_id: 'node/5695534771', is_partner: 0, days: 7 },
    ])
    expect(database.query(`
      SELECT slug, source, source_id FROM businesses
      WHERE slug IN ('the-sidewalk-cafe', 'tsukiji-sushi') ORDER BY slug
    `).all()).toEqual([
      { slug: 'the-sidewalk-cafe', source: 'osm', source_id: 'node/4718972691' },
      { slug: 'tsukiji-sushi', source: 'osm', source_id: 'node/4259746596' },
    ])
    expect(database.query(`
      SELECT slug, name, source_id, source_name FROM businesses
      WHERE slug IN ('sushistop-sawtelle-north', 'tsujita-ramen', 'wuppertal-cafe-moritz') ORDER BY slug
    `).all()).toEqual([
      { slug: 'sushistop-sawtelle-north', name: 'SushiStop Sawtelle North', source_id: 'node/6655857187', source_name: 'SushiStop' },
      { slug: 'tsujita-ramen', name: 'Tsujita Ramen', source_id: 'node/8356232919', source_name: 'Tsujita Artisan Noodle' },
      { slug: 'wuppertal-cafe-moritz', name: 'Café Moritz', source_id: 'node/898866916', source_name: 'Café Moritz' },
    ])
    expect(database.query("SELECT count(*) AS deliveries FROM orders WHERE status = 'DELIVERED'").get())
      .toEqual({ deliveries: 576 })
    expect(database.query(`
      SELECT count(*) AS runs, count(DISTINCT vehicle_type) AS profiles FROM delivery_routes WHERE status = 'completed'
    `).get()).toEqual({ runs: 384, profiles: 2 })
    expect(database.query(`
      SELECT count(*) AS runs_with_history
      FROM (
        SELECT delivery_routes.id
        FROM delivery_routes JOIN courier_pings ON courier_pings.delivery_route_id = delivery_routes.id
          AND courier_pings.courier_id = delivery_routes.courier_id
          AND courier_pings.recorded_at BETWEEN delivery_routes.started_at AND delivery_routes.completed_at
        WHERE delivery_routes.status = 'completed'
        GROUP BY delivery_routes.id
        HAVING count(*) >= 3 AND count(DISTINCT latitude) >= 2
      )
    `).get()).toEqual({ runs_with_history: 384 })
    const demoOrderTimes = database.query<{ created_at: string, business_id: number, timezone: string }, []>(`
      SELECT orders.created_at, orders.business_id, markets.timezone FROM orders
      JOIN businesses ON businesses.id = orders.business_id JOIN markets ON markets.id = businesses.market_id
    `).all()
    const hours = database.query<OpeningInterval, [number]>(`
      SELECT day_of_week AS dayOfWeek, opens_at AS opensAt, closes_at AS closesAt, is_closed AS isClosed
      FROM business_hours WHERE business_id = ?
    `)
    expect(demoOrderTimes.filter(order => openStatus(hours.all(order.business_id), order.timezone, new Date(order.created_at)).state !== 'open')).toEqual([])
    const beforePings = database.query('SELECT count(*) AS count FROM courier_pings').get()

    expect(database.query("SELECT count(*) AS count FROM demo_seed_batches WHERE name = 'community-v1'").get()).toEqual({ count: 1 })
    expect(database.query('SELECT count(*) AS count FROM place_questions').get()).toEqual({ count: 4 })
    expect(database.query('SELECT count(*) AS count FROM curated_lists').get()).toEqual({ count: 3 })
    const communityQuestion = database.query<{ id: number }, []>('SELECT id FROM place_questions ORDER BY id LIMIT 1').get()!
    database.query('UPDATE place_questions SET is_published = 0 WHERE id = ?').run(communityQuestion.id)
    const tasterProfile = database.query<{ id: number }, []>(`
      SELECT profiles.id FROM profiles JOIN users ON users.id = profiles.user_id WHERE users.email = 'maya@tipami.test'
    `).get()!
    database.query("UPDATE profiles SET bio = 'Edited profile', is_public = 0 WHERE id = ?").run(tasterProfile.id)

    const scanId = crypto.randomUUID()
    database.query('INSERT INTO storage_item_tasks (uuid, disk, path, kind, state) VALUES (?, ?, ?, ?, ?)')
      .run(scanId, 'local', 'release-qa/scan.txt', 'scan', 'queued')

    const courierVehicle = database.query<{ vehicle_type: string | null }, [string]>(
      'SELECT vehicle_type FROM couriers WHERE name = ?',
    )
    expect(courierVehicle.get('Rosa Delgado')).toEqual({ vehicle_type: 'motor_vehicle' })
    expect(courierVehicle.get('Mara Stein')).toEqual({ vehicle_type: 'bicycle' })
    database.query("UPDATE couriers SET vehicle_type = NULL WHERE name = 'Rosa Delgado'").run()
    database.query("UPDATE couriers SET vehicle_type = 'motor_vehicle' WHERE name = 'Mara Stein'").run()
    database.query(
      'INSERT INTO couriers (uuid, name, status, vehicle_number, license, phone) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(crypto.randomUUID(), 'Legacy courier', 'offline', 'Bike 0000', 'R01', '+15550001234')
    const listing = database.query<{ id: number }, []>('SELECT id FROM businesses WHERE is_partner = 0 LIMIT 1').get()
    if (!listing)
      throw new Error('Expected a seeded business listing.')

    database.query('UPDATE businesses SET deleted_at = ? WHERE id = ?')
      .run('2026-01-01T00:00:00.000Z', listing.id)
    database.query('INSERT INTO claims (uuid, business_id, status, claimant_name, claimant_email, message) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), listing.id, 'pending', 'Demo claimant', 'claimant@example.invalid', 'Please correct the opening hours.')

    const demoOperator = database.query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get('ops@tipami.test')
    if (!demoOperator)
      throw new Error('Expected the seeded demo operator.')

    const assignedRoles = database.query<{ name: string }, [number]>(`
      SELECT roles.name FROM roles JOIN user_roles ON roles.id = user_roles.role_id
      WHERE user_roles.user_id = ? ORDER BY roles.name
    `)
    expect(assignedRoles.all(demoOperator.id)).toEqual([{ name: 'demo-operator' }])
    const roleId = database.query<{ id: number }, [string]>('SELECT id FROM roles WHERE name = ?').get('admin')!.id
    database.query('UPDATE user_roles SET role_id = ? WHERE user_id = ?').run(roleId, demoOperator.id)
    database.query('UPDATE users SET email = ?, password = ? WHERE id = ?')
      .run('ops@smakelo.test', await Bun.password.hash('smakelo-demo'), demoOperator.id)

    const curated = readMarketplace(path)
    expect(curated.claims).toHaveLength(1)
    expect(curated.hidden).toHaveLength(1)

    await startRelease()

    expect(readMarketplace(path)).toEqual(curated)
    expect(database.query('SELECT is_published FROM place_questions WHERE id = ?').get(communityQuestion.id)).toEqual({ is_published: 0 })
    expect(database.query('SELECT bio, is_public FROM profiles WHERE id = ?').get(tasterProfile.id)).toEqual({ bio: 'Edited profile', is_public: 0 })
    expect(database.query('SELECT count(*) AS count FROM curated_lists').get()).toEqual({ count: 3 })
    expect(database.query('SELECT kind, state FROM storage_item_tasks WHERE uuid = ?').get(scanId))
      .toEqual({ kind: 'scan', state: 'queued' })
    expect(database.query('SELECT count(*) AS count FROM courier_pings').get()).toEqual(beforePings)
    expect(courierVehicle.get('Rosa Delgado')).toEqual({ vehicle_type: 'motor_vehicle' })
    expect(courierVehicle.get('Mara Stein')).toEqual({ vehicle_type: 'motor_vehicle' })
    expect(courierVehicle.get('Legacy courier')).toEqual({ vehicle_type: null })
    expect(assignedRoles.all(demoOperator.id)).toEqual([{ name: 'demo-operator' }])
    const migratedOperator = database.query<{ email: string, password: string }, [number]>('SELECT email, password FROM users WHERE id = ?').get(demoOperator.id)
    expect(migratedOperator?.email).toBe('ops@tipami.test')
    expect(await Bun.password.verify('tipami-demo', migratedOperator!.password)).toBe(true)

    const orderId = curated.orders[0]!.id
    const walletCustomer = database.query<{ id: number }, [string]>(`
      INSERT INTO customers (name, email, avatar) VALUES ('Reset buyer', ?, '') RETURNING id
    `).get('reset-wallet@tipami.test')!
    const grant = database.query<{ id: number }, [string, number, number, number]>(`
      INSERT INTO store_credits (uuid, customer_id, business_id, order_id, amount_cents)
      SELECT ?, ?, business_id, ?, 500 FROM orders WHERE id = ? RETURNING id
    `).get(crypto.randomUUID(), walletCustomer.id, orderId, orderId)!
    const allocation = database.query<{ id: number }, [number, number]>(`
      INSERT INTO order_wallet_allocations (order_id, store_credit_id, amount_cents) VALUES (?, ?, 500) RETURNING id
    `).get(orderId, grant.id)!
    database.run('INSERT INTO order_wallet_restorations (order_wallet_allocation_id, order_issue_id, amount_cents) VALUES (?, ?, 100)', [allocation.id, 1])

    database.query('INSERT INTO delivery_cancellations (uuid, order_id, source, payment_state) VALUES (?, ?, ?, ?)')
      .run(crypto.randomUUID(), orderId, 'kitchen', 'none')
    database.run('CREATE TABLE reset_fixture_guard (order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT)')
    database.query('INSERT INTO reset_fixture_guard (order_id) VALUES (?)').run(orderId)
    const hoursBeforeReset = database.query('SELECT COUNT(*) AS count FROM business_hours').get()
    const reviewsBeforeReset = database.query('SELECT COUNT(*) AS count FROM business_reviews').get()
    const reset = () => runDataStep(dataSteps[1]!.replace('--if-empty', '--fresh'))

    await expect(reset()).rejects.toThrow('Could not clear orders')
    expect(database.query('SELECT COUNT(*) AS count FROM business_hours').get()).toEqual(hoursBeforeReset)
    expect(database.query('SELECT COUNT(*) AS count FROM business_reviews').get()).toEqual(reviewsBeforeReset)
    expect(database.query('SELECT COUNT(*) AS count FROM delivery_cancellations').get()).toEqual({ count: 1 })
    expect(readMarketplace(path)).toEqual(curated)
    expect(database.query('SELECT store_credit_id FROM order_wallet_allocations WHERE id = ?').get(allocation.id))
      .toEqual({ store_credit_id: grant.id })

    database.run('DROP TABLE reset_fixture_guard')
    await reset()
    expect(readMarketplace(path).orders).toHaveLength(600)
    expect(database.query('SELECT COUNT(*) AS count FROM store_credits').get()).toEqual({ count: 0 })
    expect(database.query('SELECT COUNT(*) AS count FROM order_wallet_allocations').get()).toEqual({ count: 0 })
    expect(database.query('SELECT COUNT(*) AS count FROM order_wallet_restorations').get()).toEqual({ count: 0 })
    expect(database.query('SELECT COUNT(*) AS count FROM delivery_cancellations').get()).toEqual({ count: 0 })
    expect(database.query('SELECT COUNT(*) AS count FROM business_hours').get()).toEqual(hoursBeforeReset)
    expect(database.query('SELECT COUNT(*) AS count FROM business_reviews').get()).toEqual(reviewsBeforeReset)
    expect(database.query('PRAGMA foreign_key_check').all()).toEqual([])
  })
}, 180_000)

function readMarketplace(path: string) {
  using database = new Database(path, { readonly: true })

  return {
    orders: database.query<{ id: number }, []>('SELECT id, tracking_token, status, total_amount FROM orders ORDER BY id').all(),
    routes: database.query('SELECT id, courier_id, vehicle, vehicle_type, status FROM delivery_routes ORDER BY id').all(),
    tables: database.query('SELECT id, qr_token FROM tables ORDER BY id').all(),
    claims: database.query('SELECT id, uuid, business_id, status FROM claims ORDER BY id').all(),
    hidden: database.query('SELECT id, deleted_at FROM businesses WHERE deleted_at IS NOT NULL ORDER BY id').all(),
  }
}
