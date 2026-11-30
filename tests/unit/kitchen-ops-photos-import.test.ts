import { describe, expect, test } from 'bun:test'
import { encode } from 'ts-images'
import { listBusinessPhotos, readMediaPhoto, uploadBusinessPhoto, uploadReviewPhoto } from '../../app/Actions/Media/photos'
import { escalateUnacknowledgedOrders, kitchenStatusFor, kitchenTicketForOrder, merchantAnalytics, saveKitchenPrinter, setKitchenBusyMode } from '../../app/Actions/Merchant/kitchen-ops'
import { applyMenuImport, previewMenuImport } from '../../app/Actions/Merchant/menu-import'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

async function makeTinyJpeg(): Promise<Uint8Array> {
  // 4x4 RGBA solid warm terracotta square encoded cleanly via ts-images
  const data = new Uint8Array(4 * 4 * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 210
    data[i + 1] = 105
    data[i + 2] = 60
    data[i + 3] = 255
  }
  return await encode({ width: 4, height: 4, data }, 'jpeg', { quality: 80 })
}

describe('kitchen busy mode, thermal printer tickets, escalation, and analytics', () => {
  test('toggles busy mode pause and prep-time bump accurately', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const slug = `bistro-${Math.random().toString(36).slice(2, 8)}`
    database.seed('businesses', [factory.business({ slug, is_partner: 1, market_id: marketId, prep_time_minutes: 20 })])

    const now = new Date('2026-05-01T18:00:00Z')
    const paused = await setKitchenBusyMode(slug, { pauseMinutes: 30, busyPrepBumpMinutes: 15 }, now)
    expect(paused.ok).toBe(true)
    if (!paused.ok)
      return

    expect(paused.status.ordersPaused).toBe(true)
    expect(paused.status.effectivePrepMinutes).toBe(35)
    expect(paused.status.ordersPausedUntil).toBe('2026-05-01T18:30:00.000Z')

    const resumed = await setKitchenBusyMode(slug, { pauseMinutes: 0, busyPrepBumpMinutes: 0 }, now)
    expect(resumed.ok).toBe(true)
    if (resumed.ok) {
      expect(resumed.status.ordersPaused).toBe(false)
      expect(resumed.status.effectivePrepMinutes).toBe(20)
    }

    const saved = await saveKitchenPrinter(slug, { host: '192.168.1.44', port: 9100 })
    expect(saved.ok).toBe(true)
    const status = await kitchenStatusFor(slug, now)
    expect(status?.printerHost).toBe('192.168.1.44')
    expect(status?.printerPort).toBe(9100)
  })

  test('generates structured ESC/POS kitchen ticket for an order', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const slug = `noodle-${Math.random().toString(36).slice(2, 8)}`
    const [bizId] = database.seed('businesses', [factory.business({ slug, name: 'Noodle House', is_partner: 1, market_id: marketId })])
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      status: 'PROCESSING',
      order_type: 'DELIVERY',
      subtotal_cents: 1800,
      tax_amount: 0,
      delivery_fee: 300,
      service_fee_cents: 100,
      tip_amount: 200,
      total_amount: 2400,
      discount_amount: 0,
      currency: 'usd',
      special_instructions: 'Extra napkins please',
      tracking_token: crypto.randomUUID().replace(/-/g, '').slice(0, 24),
    }])
    database.seed('order_items', [{
      order_id: orderId,
      product_name: 'Tonkotsu Ramen',
      price: 1800,
      quantity: 1,
      special_instructions: 'No bamboo shoots',
    }])

    const res = await kitchenTicketForOrder(slug, orderId!)
    expect(res.ok).toBe(true)
    if (!res.ok)
      return

    expect(res.ticket.businessName).toBe('Noodle House')
    expect(res.ticket.items).toHaveLength(1)
    expect(res.ticket.items[0]?.name).toBe('Tonkotsu Ramen')
    const decoded = Buffer.from(res.ticket.escPosBase64, 'base64').toString('ascii')
    expect(decoded).toContain('NOODLE HOUSE')
    expect(decoded).toContain('1x Tonkotsu Ramen')
    expect(decoded).toContain('No bamboo shoots')
  })

  test('escalates unacknowledged orders older than 4 minutes once', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [bizId] = database.seed('businesses', [factory.business({ is_partner: 1, market_id: marketId })])
    const sixMinAgo = new Date(Date.now() - 6 * 60_000).toISOString().replace('T', ' ').slice(0, 19)
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      status: 'PENDING',
      order_type: 'PICKUP',
      subtotal_cents: 1500,
      total_amount: 1500,
      currency: 'usd',
      tracking_token: crypto.randomUUID().replace(/-/g, '').slice(0, 24),
      created_at: sixMinAgo,
    }])

    const first = await escalateUnacknowledgedOrders()
    expect(first.escalatedOrderIds).toContain(orderId!)

    // Idempotent: second sweep does not re-escalate the same order
    const second = await escalateUnacknowledgedOrders()
    expect(second.escalatedOrderIds).not.toContain(orderId!)
  })

  test('computes merchant analytics with top dish approval, repeat buyers, and 0% commission savings', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const slug = `taco-${Math.random().toString(36).slice(2, 8)}`
    const [bizId] = database.seed('businesses', [factory.business({ slug, is_partner: 1, market_id: marketId })])
    const customerId = await customerForVisitor('visitoranalytics123456', 'Repeat Diner')
    const [catId] = database.seed('categories', [{ uuid: crypto.randomUUID(), business_id: bizId, name: 'Tacos', slug: 'tacos', display_order: 1 }])
    const [prodId] = database.seed('products', [factory.product({ business_id: bizId, category_id: catId, name: 'Al Pastor Taco', price: 1000 })])

    for (let i = 0; i < 2; i++) {
      const [orderId] = database.seed('orders', [{
        uuid: crypto.randomUUID(),
        business_id: bizId,
        customer_id: customerId,
        status: 'DELIVERED',
        order_type: 'PICKUP',
        subtotal_cents: 2000,
        discount_amount: 0,
        total_amount: 2000,
        currency: 'usd',
        tracking_token: crypto.randomUUID().replace(/-/g, '').slice(0, 24),
        created_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      }])
      database.seed('order_items', [{
        order_id: orderId,
        product_id: prodId,
        product_name: 'Al Pastor Taco',
        price: 1000,
        quantity: 2,
        rating: 1,
      }])
    }

    const report = await merchantAnalytics(slug, 30)
    expect(report).not.toBeNull()
    expect(report!.orderCount).toBe(2)
    expect(report!.grossRevenueCents).toBe(4000)
    expect(report!.repeatBuyerRatePercent).toBe(100)
    expect(report!.estimatedCommissionSavedCents).toBe(1000) // 25% of $40 saved
    expect(report!.topDishes[0]?.name).toBe('Al Pastor Taco')
    expect(report!.topDishes[0]?.approvalPercent).toBe(100)
  })
})

describe('paste-text menu importer', () => {
  test('parses raw menu text with dietary tags and allergens and writes to database', async () => {
    const raw = `
      ## Starters
      Crispy Tofu Bites (Vegan, GF) $9.50
      Served with spicy peanut dipping sauce.

      ## Mains
      Margherita Pizza - Fresh mozzarella and basil $16.00
    `
    const preview = previewMenuImport(raw)
    expect(preview.totalItems).toBe(2)
    expect(preview.sections).toHaveLength(2)
    expect(preview.sections[0]?.items[0]?.dietaryTags).toContain('vegan')
    expect(preview.sections[0]?.items[0]?.allergens).toContain('peanuts')
    expect(preview.sections[1]?.items[0]?.allergens).toContain('dairy')

    const [marketId] = database.seed('markets', [factory.market()])
    const slug = `import-${Math.random().toString(36).slice(2, 8)}`
    const [bizId] = database.seed('businesses', [factory.business({ slug, is_partner: 1, market_id: marketId })])

    const applied = await applyMenuImport(slug, preview.sections)
    expect(applied.ok).toBe(true)
    if (applied.ok) {
      expect(applied.categoriesCreated).toBe(2)
      expect(applied.itemsCreated).toBe(2)
    }

    assertDatabaseHas('products', { business_id: bizId, name: 'Margherita Pizza', price: 1600 })
  })
})

describe('real merchant and review photo uploads', () => {
  test('sanitizes, stores, lists, and reads merchant hero/dish photos and review photos', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const slug = `gallery-${Math.random().toString(36).slice(2, 8)}`
    const [bizId] = database.seed('businesses', [factory.business({ slug, name: 'Sun Bakery', is_partner: 1, market_id: marketId })])
    const [catId] = database.seed('categories', [{ uuid: crypto.randomUUID(), business_id: bizId, name: 'Pastries', slug: 'pastries', display_order: 1 }])
    const [prodId] = database.seed('products', [factory.product({ business_id: bizId, category_id: catId, name: 'Almond Croissant', price: 650 })])

    const jpeg = await makeTinyJpeg()

    const uploaded = await uploadBusinessPhoto(slug, jpeg, {
      caption: 'Fresh out of the oven',
      productId: prodId,
      isHero: true,
    })
    expect(uploaded.ok).toBe(true)
    if (!uploaded.ok)
      return

    expect(uploaded.photo.position).toBe(0)
    expect(uploaded.photo.productId).toBe(prodId!)
    assertDatabaseHas('products', { id: prodId, image_url: uploaded.photo.url })

    const gallery = await listBusinessPhotos(bizId!)
    expect(gallery).toHaveLength(1)

    const fetched = await readMediaPhoto('businesses', uploaded.photo.uuid)
    expect(fetched.ok).toBe(true)
    if (fetched.ok)
      expect(fetched.bytes.length).toBeGreaterThan(20)

    // Review photo by verified author
    const visitorToken = 'visitorphototest123456'
    const customerId = await customerForVisitor(visitorToken, 'Foodie')
    const [reviewId] = database.seed('business_reviews', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      customer_id: customerId,
      rating: 5,
      title: 'Flaky perfection',
      body: 'Best croissant in town, warm and flaky.',
      dishes: 'Almond Croissant',
      owner_response: '',
      helpful_count: 0,
      is_published: 1,
    }])

    const reviewPhoto = await uploadReviewPhoto(reviewId!, { visitorToken, userId: null }, jpeg, { alt: 'Croissant crumb' })
    expect(reviewPhoto.ok).toBe(true)
    if (reviewPhoto.ok) {
      const readBack = await readMediaPhoto('reviews', reviewPhoto.photo.uuid)
      expect(readBack.ok).toBe(true)
    }
  })
})
