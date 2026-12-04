import type { DeliveryAddress } from '../Customer/address-registry'
import type { AdjustmentIntent, AdjustmentProvider } from '../Payment/adjustment-charge'
import type { NativePaymentGrant, PaymentSetup } from '../Payment/checkout'
import type { ArrivalWindow } from './arrival-window'
import type { OrderRequestLine } from './place'
import type { Discount, PricedLine, Pricing, PricingInput } from './pricing'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'
import { validAddressPoint } from '../Customer/address-registry'
import { deliveryAddressLine, distanceToDestination, resolveDeliveryAddress } from '../Customer/delivery-destination'
import { t } from '../Locale/translate'
import { orderLoyaltyDiscount } from '../Loyalty/order-redemptions'
import { ledgerDescription } from '../Money/entry-description'
import { stripeAdjustments } from '../Payment/adjustment-charge'
import { connectAllocation, connectFee, isDestinationChargePlan, orderConnectPayment } from '../Payment/order-connect'
import { MIN_STRIPE_CHARGE_CENTS } from '../Payment/sandbox'
import { customerIdsForBuyer } from '../Visitor/identity'
import { MAX_ADDED_LINES, MAX_TIP_CENTS, MIN_TIP_CENTS, TIP_WINDOW_MS } from './adjustment-limits'
import { arrivalWindow, firstEstimateMinutes } from './arrival-window'
import { orderLedgerShares } from './ledger-shares'
import { menuAvailability } from './menu-availability'
import { preparationMinutes } from './order-times'
import { priceLines, writeLines } from './place'
import { platformFeePercent, priceOrder } from './pricing'
import { publishTrackingChange } from './tracking-stream'

/**
 * Changing an order after it was placed.
 *
 * A larger tip, a switch to priority, something added, another address. Each
 * moves the total, and three things have to stay true while it does:
 *
 *   1. Every cent the customer is charged has an owner in the ledger.
 *   2. The order's columns, its ledger rows and its payment agree.
 *   3. A price comes from the database and from `priceOrder`, never from the
 *      request and never from arithmetic done here.
 *
 * So a change is never a number added to a total. The whole order is priced
 * again as it stands, which has to reproduce exactly what was stored or the
 * order is left alone; then it is priced once more with the change, and the
 * difference between the two is what the change costs. The ledger receives
 * that difference as new rows, share by share. Nothing already written is
 * edited: a ledger that can be rewritten is a ledger nobody can audit.
 *
 * Who pays, and when:
 *
 *   - An order nobody has paid for yet is simply changed. Its one payment is
 *     then for the new total, and if a payment was already being set up, its
 *     amount is moved with the provider before anything is written here.
 *   - An order that has been paid cannot have its payment edited. The
 *     difference is a charge of its own, recorded as pending, and the change
 *     is applied only once the provider confirms that charge was paid.
 *
 * Where the restaurant is paid through its own Stripe account:
 *
 *   - Unpaid, the destination charge has not been made, so its allocation
 *     (`order_connect_payments`) moves with the order and the payment's amount
 *     and application fee are moved to match.
 *   - Paid, the restaurant's share has already been transferred, once, by a
 *     charge that cannot be widened. A change's own charge is an ordinary
 *     platform charge with no destination, which is right for everything the
 *     platform holds anyway: the courier's fee and tip, the service fee, and
 *     tax where it is added on top. So a tip is always possible, and priority
 *     or another address are possible where they leave the restaurant's share
 *     alone. Anything that would move that share is refused, in words: food
 *     added to the order, and, where tax sits inside the menu price, a change
 *     to the tax carved out of it. Charging the buyer for food and holding the
 *     restaurant's part here would be money owed with no transfer to carry it.
 */

export type AdjustmentKind = 'tip' | 'priority' | 'items' | 'address'

export interface Buyer {
  visitorToken: unknown
  userId: number | null
}

export interface AllowedChanges {
  tip: boolean
  priority: boolean
  items: boolean
  address: boolean
}

/**
 * Who may pay for or confirm a change: the buyer, or the signed link the app
 * opened the payment page with, which names the order and its customer.
 */
export type ChangePayer = Buyer | NativePaymentGrant

export const NO_CHANGES: AllowedChanges = { tip: false, priority: false, items: false, address: false }

/** The provider cannot charge less than this, so a change that costs less cannot be charged at all. */

type Change
  = | { kind: 'tip', tipCents: number }
    | { kind: 'priority' }
    | { kind: 'items', lines: OrderRequestLine[] }
    | { kind: 'address', deliveryAddressId?: number, deliveryAddressToken?: string, address?: DeliveryAddress }

export interface Refusal {
  ok: false
  status: 404 | 409 | 422 | 502
  reason: string
}

export interface AdjustmentQuote {
  kind: AdjustmentKind
  /** What the change adds to the total. Negative when it makes the order cheaper. */
  amountCents: number
  /** The order as it would stand, every figure from `priceOrder`. */
  pricing: Pricing
  currency: string
  /** Whether the difference is a charge of its own, because the order has been paid. */
  needsPayment: boolean
  /** When it would arrive after a switch to priority. */
  arrival: ArrivalWindow | null
}

export interface PublicAdjustment {
  id: string
  kind: AdjustmentKind
  amountCents: number
  status: 'pending' | 'paid' | 'applied' | 'void'
  needsPayment: boolean
}

type PendingChange = Pick<PublicAdjustment, 'id' | 'kind' | 'amountCents'>

type PaymentState
  = | { state: 'none' }
    | { state: 'intent', intentId: string, paymentId: number }
    | { state: 'paid' }
    | { state: 'busy' }
    | { state: 'blocked' }

interface Subject {
  order: Record<string, unknown>
  business: Record<string, unknown>
  market: Record<string, unknown> | undefined
  payment: PaymentState
  plan: Awaited<ReturnType<typeof orderConnectPayment>>
  /** A courier holds, or is being offered, this delivery. */
  courierAssigned: boolean
  /** The food has left the restaurant. */
  pickedUp: boolean
  /** A farm share's box. Its price is the share's, and is not changed here. */
  share: boolean
}

interface Priced {
  ok: true
  base: Pricing
  next: Pricing
  lines: PricedLine[]
  requested: OrderRequestLine[]
  address: DeliveryAddress | null
}

function refuse(status: Refusal['status'], reason: string): Refusal {
  return { ok: false, status, reason }
}

/** SQLite's CURRENT_TIMESTAMP is UTC without saying so. */
function instant(value: unknown): number | null {
  if (value == null || value === '')
    return null
  const text = String(value)
  const parsed = Date.parse(/z$|[+-]\d\d:?\d\d$/i.test(text) ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? parsed : null
}

/* ------------------------------------------------------------ the order -- */

async function paymentState(orderId: number): Promise<PaymentState> {
  const rows = await db.selectFrom('payments')
    .where('order_id', '=', orderId)
    .where('payment_provider', '=', 'stripe')
    .select(['id', 'transaction_id', 'status'])
    .limit(2)
    .execute() as Array<{ id: number, transaction_id: string | null, status: string }>

  if (rows.length === 0)
    return { state: 'none' }
  const row = rows[0]!
  if (rows.length > 1 || !row.transaction_id)
    return { state: 'blocked' }
  if (row.status === 'succeeded' || row.status === 'completed')
    return { state: 'paid' }
  if (row.status === 'pending')
    return { state: 'intent', intentId: row.transaction_id, paymentId: Number(row.id) }
  // The provider has the money and has not said so yet, or the payment failed
  // or was refunded. Neither is a moment to move the total.
  return row.status === 'processing' ? { state: 'busy' } : { state: 'blocked' }
}

async function subjectFor(order: Record<string, unknown>): Promise<Subject | null> {
  const orderId = Number(order.id)
  const business = await db.selectFrom('businesses').where('id', '=', Number(order.business_id)).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!business)
    return null

  const market = await db.selectFrom('markets').where('id', '=', Number(order.market_id ?? business.market_id)).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  const stops = await db.unsafe(`
    SELECT stop.type, stop.status, delivery.status AS route_status
    FROM delivery_stops AS stop
    LEFT JOIN delivery_routes AS delivery ON delivery.id = stop.delivery_route_id
    WHERE stop.order_id = ?
  `, [orderId]).execute() as Array<{ type: string, status: string, route_status: string | null }>
  const offer = await db.selectFrom('delivery_offers').where('order_id', '=', orderId).where('status', '=', 'pending')
    .select(['id']).executeTakeFirst()
  const share = await db.selectFrom('csa_boxes').where('order_id', '=', orderId).select(['id']).executeTakeFirst()

  return {
    order,
    business,
    market,
    payment: await paymentState(orderId),
    plan: await orderConnectPayment(orderId),
    courierAssigned: Boolean(offer) || stops.some(stop => ['planned', 'active'].includes(String(stop.route_status))
      && ['pending', 'en_route', 'arrived'].includes(stop.status)),
    pickedUp: order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED'
      || stops.some(stop => stop.type === 'pickup' && stop.status === 'completed'),
    share: Boolean(share),
  }
}

/**
 * The order behind a tracking code, for the buyer who placed it.
 *
 * A stranger holding the code and a code nobody has are answered the same
 * way: the code shows where an order is, and says nothing about changing it.
 */
async function buyerSubject(token: string, buyer: ChangePayer): Promise<Subject | null> {
  if (!token)
    return null

  const order = await db.selectFrom('orders').where('tracking_token', '=', token).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!order || order.customer_id == null)
    return null

  const mine = 'customerId' in buyer
    ? Number(order.id) === buyer.orderId && Number(order.customer_id) === buyer.customerId && String(order.uuid) === buyer.uuid
    : (await customerIdsForBuyer(buyer.visitorToken, buyer.userId)).includes(Number(order.customer_id))
  return mine ? await subjectFor(order) : null
}

async function subjectById(orderId: number): Promise<Subject | null> {
  const order = await db.selectFrom('orders').where('id', '=', orderId).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  return order ? await subjectFor(order) : null
}

function taxInside(subject: Subject): boolean {
  return String(subject.market?.tax_mode ?? 'exclusive') === 'inclusive'
}

/**
 * Which changes this order can still take.
 *
 * `paidFor` is for a change whose charge has already been paid: the money is
 * in hand, so a tip is honoured even if the two hours ran out while the buyer
 * was typing a card number. Everything else is asked again, since a kitchen
 * that started cooking cannot un-start because a payment arrived.
 */
function allowed(subject: Subject, now: Date, paidFor = false): AllowedChanges {
  const { order, payment, plan } = subject
  const status = String(order.status)
  const delivery = order.order_type === 'DELIVERY'
  const live = ['PENDING', 'PROCESSING', 'SHIPPED'].includes(status)

  // A table's rounds are paid on the table's bill, a farm share's box is the
  // share's price, and a payment in flight or in doubt is no time to move a total.
  if (order.tab_id != null || order.table_id != null || subject.share || status === 'CANCELLED' || status === 'REFUNDED'
    || payment.state === 'busy' || payment.state === 'blocked' || (plan && !isDestinationChargePlan(plan)))
    return NO_CHANGES

  // The restaurant of a paid destination charge has already been sent its
  // share. A change may not move that share: there is no second transfer here
  // to carry the difference, and inventing one is how a ledger stops matching.
  const merchantPaid = payment.state === 'paid' && Boolean(plan)
  const movesTaxInsideShare = merchantPaid && taxInside(subject)

  const delivered = instant(order.delivered_at) ?? instant(order.updated_at) ?? instant(order.created_at) ?? 0
  const tipOpen = status !== 'DELIVERED' || paidFor || now.valueOf() - delivered <= TIP_WINDOW_MS

  return {
    tip: delivery && (live || status === 'OUT_FOR_DELIVERY' || status === 'DELIVERED') && tipOpen
      && Number(order.tip_amount ?? 0) < MAX_TIP_CENTS,
    priority: delivery && live && !subject.pickedUp && order.scheduled_for == null
      && String(order.delivery_speed ?? 'standard') !== 'priority' && !movesTaxInsideShare,
    items: status === 'PENDING' && (delivery || order.order_type === 'PICKUP') && !merchantPaid,
    address: delivery && live && !subject.pickedUp && !subject.courierAssigned && !movesTaxInsideShare,
  }
}

/** What the buyer can change or still pay for from their tracking page. */
export async function trackingChangesFor(orderId: number, now = new Date()): Promise<{ changes: AllowedChanges, pendingChanges: PendingChange[] }> {
  const subject = await subjectById(orderId)
  const changes = subject ? allowed(subject, now) : NO_CHANGES
  if (subject?.payment.state !== 'paid' || !Object.values(changes).some(Boolean))
    return { changes, pendingChanges: [] }

  const pending = await db.selectFrom('order_adjustments').where('order_id', '=', orderId)
    .where('status', '=', 'pending').orderBy('id').select(['uuid', 'kind', 'amount_cents']).execute()
  const pendingChanges = (pending as Pick<AdjustmentRow, 'uuid' | 'kind' | 'amount_cents'>[])
    .filter(row => changes[row.kind])
    .map(row => ({ id: row.uuid, kind: row.kind, amountCents: row.amount_cents }))
  return { changes, pendingChanges }
}

/* ------------------------------------------------------------ the price -- */

async function storedLines(orderId: number): Promise<PricedLine[]> {
  const rows = await db.selectFrom('order_items').where('order_id', '=', orderId).orderBy('id')
    .select(['product_id', 'product_name', 'quantity', 'price']).execute() as Array<Record<string, unknown>>

  // A stored line's price already has its options folded in, copied from the
  // menu the day it was ordered. It is priced as it was sold, not as the menu
  // reads today.
  return rows.map(row => ({
    productId: Number(row.product_id ?? 0),
    name: String(row.product_name ?? ''),
    unitPriceCents: Number(row.price ?? 0),
    quantity: Number(row.quantity ?? 1),
    modifiers: [],
  }))
}

async function storedDiscount(order: Record<string, unknown>, loyaltyDiscountCents: number): Promise<Discount | null> {
  if (order.coupon_id != null) {
    const coupon = await db.selectFrom('coupons').where('id', '=', Number(order.coupon_id))
      .select(['discount_type', 'discount_value', 'max_discount_amount']).executeTakeFirst() as Record<string, unknown> | undefined
    if (coupon) {
      return {
        type: coupon.discount_type === 'percentage' ? 'percentage' : 'fixed_amount',
        value: Number(coupon.discount_value ?? 0),
        maxCents: coupon.max_discount_amount == null ? null : Number(coupon.max_discount_amount),
      }
    }
  }

  const taken = Number(order.discount_amount ?? 0) - loyaltyDiscountCents
  return taken > 0 ? { type: 'fixed_amount', value: taken } : null
}

function fulfilmentOf(order: Record<string, unknown>): string {
  return String(order.order_type ?? '').toLowerCase()
}

/** Everything `priceOrder` needs to price the order as it stands today. */
async function storedInput(subject: Subject): Promise<PricingInput | null> {
  const { order, business, market } = subject
  let distanceMeters = 0

  if (order.order_type === 'DELIVERY') {
    const destination = { latitude: order.delivery_latitude, longitude: order.delivery_longitude }
    const distance = validAddressPoint(destination) ? distanceToDestination(business, destination) : null
    if (distance === null)
      return null
    distanceMeters = distance
  }

  const loyaltyDiscountCents = await orderLoyaltyDiscount(Number(order.id))
  return {
    lines: await storedLines(Number(order.id)),
    fulfilment: fulfilmentOf(order),
    distanceMeters,
    taxRatePercent: Number(market?.default_tax_rate ?? 0),
    taxMode: taxInside(subject) ? 'inclusive' : 'exclusive',
    platformFeePercent: platformFeePercent(),
    tipCents: Number(order.tip_amount ?? 0),
    merchantDelivery: Number(order.merchant_delivery) === 1,
    deliverySpeed: order.delivery_speed === 'priority' ? 'priority' : 'standard',
    storeTipCents: Number(order.store_tip_cents ?? 0),
    discount: await storedDiscount(order, loyaltyDiscountCents),
    loyaltyDiscountCents,
  }
}

/**
 * Whether pricing the order again gives what was written when it was placed.
 *
 * If it does not, something this file cannot see has moved since (a tax rate,
 * a fee, the restaurant's position), and a difference taken from two prices
 * that disagree about the past would charge for that as well as for the
 * change. The order is left alone.
 */
function reproduces(pricing: Pricing, order: Record<string, unknown>): boolean {
  return pricing.subtotalCents === Number(order.subtotal_cents ?? 0)
    && pricing.discountCents === Number(order.discount_amount ?? 0)
    && pricing.taxCents === Number(order.tax_amount ?? 0)
    && pricing.deliveryFeeCents === Number(order.delivery_fee ?? 0)
    && pricing.priorityFeeCents === Number(order.priority_fee_cents ?? 0)
    && pricing.serviceFeeCents === Number(order.service_fee_cents ?? 0)
    && pricing.tipCents === Number(order.tip_amount ?? 0)
    && pricing.storeTipCents === Number(order.store_tip_cents ?? 0)
    && pricing.totalCents === Number(order.total_amount ?? 0)
}

function readChange(body: any): Change | null {
  const kind = String(body?.kind ?? '')

  if (kind === 'tip') {
    const tipCents = Math.round(Number(body?.tipCents))
    return Number.isSafeInteger(tipCents) ? { kind, tipCents } : null
  }
  if (kind === 'priority')
    return { kind }
  if (kind === 'items') {
    const raw = Array.isArray(body?.lines) ? body.lines : []
    if (raw.length < 1 || raw.length > MAX_ADDED_LINES)
      return null
    const lines = (raw as any[]).map(line => ({
      productId: Number(line?.productId),
      quantity: Number(line?.quantity ?? 1),
      modifierIds: Array.isArray(line?.modifierIds) ? line.modifierIds.map(Number).filter(Number.isFinite) : [],
      notes: typeof line?.notes === 'string' ? line.notes.slice(0, 300) : '',
    }))
    return lines.every(line => Number.isFinite(line.productId)) ? { kind, lines } : null
  }
  if (kind === 'address') {
    const id = Number(body?.deliveryAddressId)
    const stored = body?.address
    return {
      kind,
      deliveryAddressId: Number.isSafeInteger(id) && id > 0 ? id : undefined,
      deliveryAddressToken: typeof body?.deliveryAddressToken === 'string' ? body.deliveryAddressToken : undefined,
      // Only ever read back from a change this file stored itself.
      ...(stored && validAddressPoint(stored) ? { address: stored as DeliveryAddress } : {}),
    }
  }
  return null
}

/** What a change is kept as until it is paid for: enough to make it again, and nothing a request can widen. */
function storedChange(change: Change, priced: Priced): Record<string, unknown> {
  if (change.kind === 'tip')
    return { kind: 'tip', tipCents: change.tipCents }
  if (change.kind === 'items')
    return { kind: 'items', lines: change.lines }
  if (change.kind === 'address')
    return { kind: 'address', address: priced.address }
  return { kind: 'priority' }
}

/**
 * Price the order as it stands, and as it would stand with the change.
 *
 * The request names a change and nothing about what it costs. The lines of an
 * addition are looked up and validated by the same code that prices a new
 * order, and an address is one the address check confirmed, exactly as at
 * checkout.
 */
async function price(subject: Subject, change: Change, buyer: Buyer | null, now: Date): Promise<Priced | Refusal> {
  const { order, business, market } = subject
  const input = await storedInput(subject)
  const base = input && priceOrder(input)
  if (!input || !base || !reproduces(base, order))
    return refuse(409, t('order_changes.cannot_reprice'))

  let next: PricingInput = input
  let lines: PricedLine[] = []
  let requested: OrderRequestLine[] = []
  let address: DeliveryAddress | null = null

  if (change.kind === 'tip') {
    if (change.tipCents < MIN_TIP_CENTS || change.tipCents > MAX_TIP_CENTS || base.tipCents + change.tipCents > MAX_TIP_CENTS)
      return refuse(422, t('order_changes.tip_invalid'))
    next = { ...input, tipCents: base.tipCents + change.tipCents }
  }
  else if (change.kind === 'priority') {
    next = { ...input, deliverySpeed: 'priority' }
  }
  else if (change.kind === 'items') {
    const serviceTime = order.scheduled_for ? new Date(String(order.scheduled_for)) : now
    const availability = await menuAvailability(Number(business.id), localTime(serviceTime, marketTimezone(market?.timezone)))
    const added = await priceLines(Number(business.id), change.lines, availability.available)
    if ('reason' in added)
      return refuse(422, added.reason)
    lines = added.lines
    requested = change.lines
    next = { ...input, lines: [...input.lines, ...lines] }
  }
  else {
    const marketSlug = String(market?.slug ?? '')
    if (Number(market?.is_active) !== 1 || !marketSlug)
      return refuse(422, t('checkout.address_lookup_unavailable'))

    // A change that was paid for carries the address it was confirmed with.
    // Anything from a request goes through the same confirmation as checkout.
    address = change.address ?? (buyer
      ? await resolveDeliveryAddress({
          deliveryAddressId: change.deliveryAddressId,
          deliveryAddressToken: change.deliveryAddressToken,
          userId: buyer.userId,
          visitorToken: buyer.visitorToken,
        }, marketSlug)
      : null)
    if (!address)
      return refuse(422, t('checkout.address_unconfirmed'))

    const distance = distanceToDestination(business, address)
    if (distance === null)
      return refuse(422, t('checkout.address_lookup_unavailable'))
    if (distance > Number(business.delivery_radius_meters ?? 0))
      return refuse(422, t('checkout.address_outside_delivery', { business: String(business.name) }))
    next = { ...input, distanceMeters: distance }
  }

  return { ok: true, base, next: priceOrder(next), lines, requested, address }
}

function merchantShare(pricing: Pricing): number {
  return pricing.split.businessCents - (pricing.taxMode === 'inclusive' ? pricing.taxCents : 0)
}

/* ------------------------------------------------------------- applying -- */

/**
 * Write a change: the order's own figures, anything added to it, and the
 * ledger rows for the difference. Always inside the caller's transaction.
 */
async function apply(subject: Subject, priced: Priced, change: Change, uuid: string): Promise<void> {
  const { order, business, plan } = subject
  const { base, next } = priced
  const orderId = Number(order.id)
  const currency = String(order.currency ?? 'usd')

  await db.updateTable('orders').set({
    subtotal_cents: next.subtotalCents,
    discount_amount: next.discountCents,
    tax_amount: next.taxCents,
    delivery_fee: next.deliveryFeeCents,
    priority_fee_cents: next.priorityFeeCents,
    service_fee_cents: next.serviceFeeCents,
    tip_amount: next.tipCents,
    total_amount: next.totalCents,
    ...(change.kind === 'priority'
      ? {
          delivery_speed: 'priority',
          estimated_delivery_time: String(firstEstimateMinutes(preparationMinutes(business.prep_time_minutes), 'delivery', 'priority')),
        }
      : {}),
    ...(change.kind === 'address' && priced.address
      ? {
          delivery_address: deliveryAddressLine(priced.address),
          delivery_latitude: priced.address.latitude,
          delivery_longitude: priced.address.longitude,
          // The pin belonged to the door it was dropped on.
          dropoff_pin_latitude: null,
          dropoff_pin_longitude: null,
        }
      : {}),
  } as never).where('id', '=', orderId).execute()

  if (priced.lines.length)
    await writeLines(orderId, priced.lines, priced.requested)

  // The courier's rows carry the courier once one has accepted, and nobody
  // until then. The difference goes to whoever holds the rest.
  const held = await db.selectFrom('ledger_entries').where('order_id', '=', orderId).where('party_type', '=', 'courier')
    .where('kind', 'in', ['delivery_fee', 'tip']).select(['party_id']).orderBy('id', 'desc').executeTakeFirst() as { party_id: number } | undefined
  const partyIds = { business: Number(business.id), platform: 0, tax: 0, courier: Number(held?.party_id ?? 0) }

  const before = orderLedgerShares(base)
  for (const [index, share] of orderLedgerShares(next).entries()) {
    const difference = share.cents - before[index]!.cents
    if (difference === 0)
      continue

    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type: share.partyType,
      party_id: partyIds[share.partyType],
      kind: share.kind,
      amount_cents: difference,
      currency,
      ...ledgerDescription(share.key),
      external_reference: `order-adjustment:${uuid}`,
    } as never).executeTakeFirst()
  }

  // The payment of an unpaid destination charge is split by this row. It moves
  // with the order, under the same test the order was placed under.
  if (plan && !plan.stripe_charge_id && subject.payment.state !== 'paid') {
    const allocation = connectAllocation(next, 0)
    if (!allocation)
      throw new Error('The changed order cannot be allocated to its Stripe destination.')
    await db.updateTable('order_connect_payments').set(allocation).where('id', '=', plan.id).execute()
  }

  if (subject.payment.state === 'intent')
    await db.updateTable('payments').set({ amount: next.totalCents }).where('id', '=', subject.payment.paymentId).execute()
}

async function record(orderId: number, uuid: string, change: Change, priced: Priced, status: 'pending' | 'applied'): Promise<void> {
  await db.insertInto('order_adjustments').values({
    uuid,
    order_id: orderId,
    kind: change.kind,
    amount_cents: Math.max(0, priced.next.totalCents - priced.base.totalCents),
    payload: JSON.stringify({ change: storedChange(change, priced), differenceCents: priced.next.totalCents - priced.base.totalCents }),
    status,
    payment_reference: '',
  } as never).executeTakeFirst()
}

/* -------------------------------------------------------------- asking -- */

function quoteOf(subject: Subject, change: Change, priced: Priced, now: Date): AdjustmentQuote {
  const { order, business } = subject
  const amountCents = priced.next.totalCents - priced.base.totalCents

  return {
    kind: change.kind,
    amountCents,
    pricing: priced.next,
    currency: String(order.currency ?? 'usd'),
    needsPayment: subject.payment.state === 'paid' && amountCents > 0,
    arrival: change.kind === 'priority'
      ? arrivalWindow({
          orderType: 'DELIVERY',
          placedAt: order.created_at,
          estimatedMinutes: firstEstimateMinutes(preparationMinutes(business.prep_time_minutes), 'delivery', 'priority'),
          scheduledFor: null,
          etaAt: null,
          now,
        })
      : null,
  }
}

type Considered = { ok: true, subject: Subject, change: Change, priced: Priced } | Refusal

/** Everything short of writing: is it this buyer's, is it still possible, and what would it cost. */
async function consider(token: string, buyer: Buyer, body: any, now: Date): Promise<Considered> {
  const subject = await buyerSubject(token, buyer)
  if (!subject)
    return refuse(404, t('order_changes.missing'))

  const change = readChange(body)
  if (!change)
    return refuse(422, t('order_changes.invalid'))
  // A stored address is only ever read from this file's own records.
  if (change.kind === 'address')
    delete change.address

  if (!allowed(subject, now)[change.kind])
    return refuse(409, t('order_changes.no_longer_possible'))

  const priced = await price(subject, change, buyer, now)
  if (!priced.ok)
    return priced

  const difference = priced.next.totalCents - priced.base.totalCents
  if (subject.payment.state === 'paid') {
    // What was paid cannot be un-paid from here: a cheaper order would be a
    // refund of part of a charge, which belongs to the refund code and its
    // checks, not to an edit.
    if (difference < 0)
      return refuse(409, t('order_changes.would_refund'))
    if (difference > 0 && difference < MIN_STRIPE_CHARGE_CENTS)
      return refuse(409, t('order_changes.too_small'))
    if (subject.plan && merchantShare(priced.next) !== merchantShare(priced.base))
      return refuse(409, t('order_changes.merchant_paid'))
  }
  else if (Number(subject.order.requires_checkout_payment) === 1
    && priced.next.totalCents > 0 && priced.next.totalCents < MIN_STRIPE_CHARGE_CENTS) {
    return refuse(422, t('checkout.card_minimum'))
  }

  // The buyer agreed to a figure. If the menu or a fee moved after they were
  // shown it, they are shown the new one before anything is written or charged.
  const expected = body?.expectedCents
  if (expected !== undefined && expected !== null && Number(expected) !== difference)
    return refuse(409, t('order_changes.price_changed'))

  return { ok: true, subject, change, priced }
}

/** `POST .../adjustments/quote`: what a change would cost. Nothing is written. */
export async function quoteAdjustment(token: string, buyer: Buyer, body: any, now = new Date()): Promise<{ ok: true, quote: AdjustmentQuote } | Refusal> {
  const considered = await consider(token, buyer, body, now)
  return considered.ok ? { ok: true, quote: quoteOf(considered.subject, considered.change, considered.priced, now) } : considered
}

function publicAdjustment(uuid: string, change: Change, priced: Priced, status: PublicAdjustment['status']): PublicAdjustment {
  return {
    id: uuid,
    kind: change.kind,
    amountCents: Math.max(0, priced.next.totalCents - priced.base.totalCents),
    status,
    needsPayment: status === 'pending',
  }
}

type Requested = { ok: true, adjustment: PublicAdjustment, quote: AdjustmentQuote } | Refusal

/**
 * `POST .../adjustments`: make a change.
 *
 * Applied at once when nobody has paid for the order yet, or when it costs
 * nothing. Otherwise recorded as pending, to be applied when its charge is paid.
 */
export async function requestAdjustment(
  token: string,
  buyer: Buyer,
  body: any,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
  now = new Date(),
): Promise<Requested> {
  const uuid = crypto.randomUUID()

  // Decided and written in one transaction wherever no provider is involved,
  // so two changes pressed at once are each priced against a settled order.
  const first = await db.transaction(async (): Promise<Requested | { ok: 'provider', considered: Extract<Considered, { ok: true }> }> => {
    const considered = await consider(token, buyer, body, now)
    if (!considered.ok)
      return considered

    const { subject, change, priced } = considered
    const difference = priced.next.totalCents - priced.base.totalCents
    const quote = quoteOf(subject, change, priced, now)

    if (subject.payment.state === 'intent')
      return { ok: 'provider', considered }

    if (subject.payment.state === 'paid' && difference > 0) {
      await record(Number(subject.order.id), uuid, change, priced, 'pending')
      return { ok: true, adjustment: publicAdjustment(uuid, change, priced, 'pending'), quote }
    }

    await apply(subject, priced, change, uuid)
    await record(Number(subject.order.id), uuid, change, priced, 'applied')
    return { ok: true, adjustment: publicAdjustment(uuid, change, priced, 'applied'), quote }
  }, sqliteWriteOptions())

  if (first.ok !== 'provider') {
    if (first.ok && first.adjustment.status === 'applied')
      await publishTrackingChange(await orderIdFor(token))
    return first
  }

  return await amendThenApply(token, buyer, body, uuid, first.considered, loadProvider, now)
}

async function orderIdFor(token: string): Promise<number | null> {
  const order = await db.selectFrom('orders').where('tracking_token', '=', token).select(['id']).executeTakeFirst()
  return order ? Number(order.id) : null
}

const UNPAID = ['requires_payment_method', 'requires_confirmation', 'requires_action']

/**
 * Change an unpaid order whose payment is already being set up.
 *
 * The payment's amount is moved with the provider first. Only if the provider
 * took the new amount is the order written, and if the order then turns out to
 * have moved underneath, the amount is put back. An intent for one amount and
 * an order for another is the one state this must never leave behind.
 */
async function amendThenApply(
  token: string,
  buyer: Buyer,
  body: any,
  uuid: string,
  considered: Extract<Considered, { ok: true }>,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }>,
  now: Date,
): Promise<Requested> {
  const { subject, priced } = considered
  if (subject.payment.state !== 'intent')
    return refuse(409, t('order_changes.no_longer_possible'))

  const provider = await loadProvider()
  if ('reason' in provider)
    return refuse(422, provider.reason)

  const intentId = subject.payment.intentId
  const fee = (pricing: Pricing) => {
    if (!subject.plan)
      return undefined
    const allocation = connectAllocation(pricing, 0)
    return allocation ? connectFee({ ...subject.plan, ...allocation }) : null
  }
  const nextFee = fee(priced.next)
  if (nextFee === null)
    return refuse(409, t('order_changes.cannot_reprice'))

  let amended: AdjustmentIntent
  try {
    amended = await provider.amend(intentId, priced.next.totalCents, nextFee)
  }
  catch {
    // Most often a payment that went through while the change was being typed.
    return refuse(409, t('order_changes.payment_moved'))
  }

  const putBack = async () => {
    try {
      await provider.amend(intentId, priced.base.totalCents, fee(priced.base) ?? undefined)
    }
    catch {
      // The checkout refuses an intent that does not match its order, so a
      // failure here stops a payment for the wrong amount; it cannot take one.
    }
  }

  if (amended.id !== intentId || amended.amount !== priced.next.totalCents || !UNPAID.includes(amended.status)) {
    await putBack()
    return refuse(409, t('order_changes.payment_moved'))
  }

  const result = await db.transaction(async (): Promise<Requested> => {
    const again = await consider(token, buyer, body, now)
    if (!again.ok)
      return again
    if (again.subject.payment.state !== 'intent' || again.subject.payment.intentId !== intentId
      || again.priced.base.totalCents !== priced.base.totalCents || again.priced.next.totalCents !== priced.next.totalCents)
      return refuse(409, t('order_changes.payment_moved'))

    await apply(again.subject, again.priced, again.change, uuid)
    await record(Number(again.subject.order.id), uuid, again.change, again.priced, 'applied')
    return {
      ok: true,
      adjustment: publicAdjustment(uuid, again.change, again.priced, 'applied'),
      quote: quoteOf(again.subject, again.change, again.priced, now),
    }
  }, sqliteWriteOptions()).catch((): Requested => refuse(409, t('order_changes.payment_moved')))

  if (!result.ok)
    await putBack()
  else
    await publishTrackingChange(Number(subject.order.id))
  return result
}

/* -------------------------------------------------------------- paying -- */

interface AdjustmentRow {
  id: number
  uuid: string
  order_id: number
  kind: AdjustmentKind
  amount_cents: number
  payload: string
  status: PublicAdjustment['status']
  payment_reference: string
}

async function adjustmentRow(uuid: string): Promise<AdjustmentRow | undefined> {
  if (!/^[\da-f-]{36}$/i.test(uuid))
    return undefined
  return await db.selectFrom('order_adjustments').where('uuid', '=', uuid).selectAll().executeTakeFirst() as AdjustmentRow | undefined
}

function unavailable(reason: string, row: AdjustmentRow, currency: string): PaymentSetup {
  return { configured: false, publishableKey: '', reason, amountCents: row.amount_cents, currency }
}

/** Whether a provider's intent is this change's charge, for this order, for this amount, in the sandbox. */
function chargeMatches(intent: AdjustmentIntent, row: AdjustmentRow, order: Record<string, unknown>): boolean {
  return intent.livemode === false
    && intent.metadata.orderAdjustment === row.uuid
    && intent.metadata.orderId === String(order.id)
    && intent.metadata.orderUuid === String(order.uuid)
    && intent.amount === row.amount_cents
    && intent.currency === String(order.currency ?? '').toLowerCase()
    // A change's charge is the platform's own: the tip and the courier's fee
    // are held here like the rest of the courier's share, never sent on.
    && !intent.transfer_data?.destination && !intent.application_fee_amount
    && (intent.status !== 'succeeded' || intent.amount_received === row.amount_cents)
}

/** `POST .../adjustments/{id}/pay`: the payment form for a pending change, or the news that it is paid. */
export async function payAdjustment(
  token: string,
  buyer: ChangePayer,
  uuid: string,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
  now = new Date(),
): Promise<PaymentSetup | null> {
  const subject = await buyerSubject(token, buyer)
  const row = subject && await adjustmentRow(uuid)
  if (!subject || !row || row.order_id !== Number(subject.order.id))
    return null

  const { order } = subject
  const currency = String(order.currency ?? 'usd')
  if (row.status === 'applied')
    return { configured: false, publishableKey: '', paid: true, amountCents: row.amount_cents, currency }
  // Void with a charge behind it means the charge was given back, and the
  // buyer who paid it is owed that sentence and not a vaguer one.
  if (row.status === 'void' && row.payment_reference)
    return unavailable(t('order_changes.refunded'), row, currency)
  if (row.status === 'void' || row.amount_cents < MIN_STRIPE_CHARGE_CENTS)
    return unavailable(t('order_changes.no_longer_possible'), row, currency)

  const payable = subject.payment.state === 'paid' && allowed(subject, now)[row.kind]
  if (!row.payment_reference && !payable)
    return unavailable(t('order_changes.no_longer_possible'), row, currency)

  const provider = await loadProvider()
  if ('reason' in provider)
    return unavailable(provider.reason, row, currency)

  let intent: AdjustmentIntent
  try {
    intent = row.payment_reference
      ? await provider.retrieve(row.payment_reference)
      : await provider.charge({ uuid: row.uuid, amountCents: row.amount_cents, currency, orderId: Number(order.id), orderUuid: String(order.uuid) })
  }
  catch {
    return unavailable(t('order_changes.provider_unavailable'), row, currency)
  }

  if ((row.payment_reference && intent.id !== row.payment_reference) || !chargeMatches(intent, row, order))
    return unavailable(t('order_changes.payment_mismatch'), row, currency)

  // Kept even if the page closes while the provider answers, so a charge that
  // was started can always be found again and settled or given back.
  if (!row.payment_reference) {
    await db.updateTable('order_adjustments').set({ payment_reference: intent.id } as never)
      .where('id', '=', row.id).where('payment_reference', '=', '').execute()
  }

  if (intent.status === 'succeeded') {
    const settled = await settleAdjustment(row.uuid, loadProvider, now)
    return settled.ok
      ? { configured: false, publishableKey: '', paid: true, amountCents: row.amount_cents, currency }
      : unavailable(settled.reason, row, currency)
  }

  if (!payable)
    return unavailable(t('order_changes.no_longer_possible'), row, currency)

  if (!intent.client_secret || !UNPAID.includes(intent.status))
    return unavailable(intent.status === 'processing' ? t('order_changes.processing') : t('order_changes.no_longer_possible'), row, currency)

  return { configured: true, publishableKey: provider.publishableKey, clientSecret: intent.client_secret, amountCents: row.amount_cents, currency }
}

/** `POST .../adjustments/{id}/confirm`: the buyer's page says the charge went through. The provider is asked. */
export async function confirmAdjustment(
  token: string,
  buyer: ChangePayer,
  uuid: string,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
  now = new Date(),
): Promise<{ ok: true } | Refusal> {
  const subject = await buyerSubject(token, buyer)
  const row = subject && await adjustmentRow(uuid)
  if (!subject || !row || row.order_id !== Number(subject.order.id))
    return refuse(404, t('order_changes.missing'))

  return await settleAdjustment(uuid, loadProvider, now)
}

/**
 * Apply a change whose charge the provider says was paid.
 *
 * Reached from the buyer's page and from the provider's webhook, in either
 * order and any number of times: a change is applied once. The page's word is
 * never taken for it. The intent is read back from the provider and has to be
 * this change's, for this amount, and succeeded.
 *
 * If the order has moved on so that the change can no longer be made (the
 * kitchen started, a courier picked it up), the charge is given back and the
 * change is void. Money for something that did not happen is not kept.
 */
export async function settleAdjustment(
  uuid: string,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
  now = new Date(),
): Promise<{ ok: true } | Refusal> {
  const row = await adjustmentRow(uuid)
  if (!row)
    return refuse(404, t('order_changes.missing'))
  if (row.status === 'applied')
    return { ok: true }
  if (!row.payment_reference)
    return refuse(422, t('order_changes.not_paid'))

  const provider = await loadProvider()
  if ('reason' in provider)
    return refuse(422, provider.reason)

  const order = await db.selectFrom('orders').where('id', '=', row.order_id).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!order)
    return refuse(404, t('order_changes.missing'))

  let intent: AdjustmentIntent
  try {
    intent = await provider.retrieve(row.payment_reference)
  }
  catch {
    return refuse(502, t('order_changes.provider_unavailable'))
  }

  if (intent.id !== row.payment_reference || !chargeMatches(intent, row, order))
    return refuse(422, t('order_changes.payment_mismatch'))
  if (intent.status !== 'succeeded')
    return refuse(422, t('order_changes.not_paid'))

  const outcome = await db.transaction(async (): Promise<'applied' | 'refund'> => {
    const current = await adjustmentRow(uuid)
    if (!current || current.status === 'applied')
      return 'applied'
    if (current.status === 'void')
      return 'refund'
    if (current.status === 'pending')
      await db.updateTable('order_adjustments').set({ status: 'paid' } as never).where('id', '=', current.id).execute()

    const subject = await subjectById(current.order_id)
    const change = readChange(JSON.parse(current.payload || '{}').change)
    if (!subject || !change || subject.payment.state !== 'paid' || !allowed(subject, now, true)[change.kind])
      return 'refund'

    const priced = await price(subject, change, null, now)
    // Charged for one difference and owed another is not a change to apply:
    // the menu, the fee or the order moved between the quote and the payment.
    if (!priced.ok || priced.next.totalCents - priced.base.totalCents !== current.amount_cents
      || (subject.plan && merchantShare(priced.next) !== merchantShare(priced.base)))
      return 'refund'

    await apply(subject, priced, change, current.uuid)
    await db.updateTable('order_adjustments').set({ status: 'applied' } as never).where('id', '=', current.id).execute()
    return 'applied'
  }, sqliteWriteOptions())

  if (outcome === 'applied') {
    await publishTrackingChange(row.order_id)
    return { ok: true }
  }

  // Said to be given back only once the provider has the refund in hand. Until
  // then the answer is one a webhook retries on, so a refund that failed once
  // is asked for again and not left as money held for nothing.
  return await refundUnapplied(row, provider)
    ? refuse(409, t('order_changes.refunded'))
    : refuse(502, t('order_changes.refund_pending'))
}

/**
 * Give back a charge whose change could not be made, and mark the change void
 * once the provider has it in hand. Answers whether it does.
 */
async function refundUnapplied(row: AdjustmentRow, provider: AdjustmentProvider): Promise<boolean> {
  try {
    const refund = await provider.refund(row.payment_reference, row.amount_cents, row.uuid)
    if (refund.amount !== row.amount_cents || (refund.status !== 'succeeded' && refund.status !== 'pending'))
      return false

    const payload = { ...JSON.parse(row.payload || '{}'), refund: { id: refund.id, cents: refund.amount } }
    await db.updateTable('order_adjustments').set({ status: 'void', payload: JSON.stringify(payload) } as never)
      .where('id', '=', row.id).where('status', 'in', ['paid', 'pending', 'void']).execute()
    return true
  }
  catch {
    // Left as paid: the next confirmation, or the webhook's next delivery,
    // comes through here again and tries once more.
    return false
  }
}

/**
 * For the payment webhook: a signed event about a change's charge.
 *
 * Returns whether the event is dealt with. An event is only a reason to look:
 * `settleAdjustment` reads the charge back from the provider before anything
 * is applied.
 */
export async function settleAdjustmentEvent(
  intentId: string,
  metadata: Record<string, string>,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
): Promise<boolean> {
  const row = await adjustmentRow(String(metadata.orderAdjustment ?? ''))
  if (!row || !/^pi_\w+$/.test(intentId))
    return true
  // The reference is written when the charge is created. An event for an
  // intent this change does not know is not this change's.
  if (row.payment_reference && row.payment_reference !== intentId)
    return true
  if (!row.payment_reference) {
    await db.updateTable('order_adjustments').set({ payment_reference: intentId } as never)
      .where('id', '=', row.id).where('payment_reference', '=', '').execute()
  }

  const settled = await settleAdjustment(row.uuid, loadProvider)
  // Refunded, or not this change's charge after all: nothing a retry would fix.
  return settled.ok || settled.status === 409 || settled.status === 404
}

/** `GET .../adjustments`: what was changed, what is waiting to be paid, and what can still be changed. */
/**
 * The signed link the app opens to pay for a change on a paid order, in the
 * same payment page as the order itself. Nothing is charged here.
 */
export async function nativeAdjustmentGrant(token: string, buyer: Buyer, uuid: string): Promise<{ state: 'complete' } | { state: 'payment', grant: NativePaymentGrant } | null> {
  const subject = await buyerSubject(token, buyer)
  const row = subject && await adjustmentRow(uuid)
  if (!subject || !row || row.order_id !== Number(subject.order.id))
    return null
  if (row.status === 'applied')
    return { state: 'complete' }
  const { order } = subject
  return { state: 'payment', grant: { orderId: Number(order.id), customerId: Number(order.customer_id), uuid: String(order.uuid), trackingToken: token, changeId: uuid } }
}

export async function listAdjustments(token: string, buyer: Buyer, now = new Date()) {
  const subject = await buyerSubject(token, buyer)
  if (!subject)
    return null

  const rows = await db.selectFrom('order_adjustments').where('order_id', '=', Number(subject.order.id))
    .where('status', 'in', ['pending', 'paid', 'applied']).orderBy('id').selectAll().execute() as unknown as AdjustmentRow[]

  return {
    changes: allowed(subject, now),
    paid: subject.payment.state === 'paid',
    tipCents: Number(subject.order.tip_amount ?? 0),
    // What a percentage of a tip is a percentage of: the food, as at checkout.
    subtotalCents: Number(subject.order.subtotal_cents ?? 0),
    totalCents: Number(subject.order.total_amount ?? 0),
    currency: String(subject.order.currency ?? 'usd'),
    // Which market's addresses can be delivered to, for the address sheet.
    market: String(subject.market?.slug ?? ''),
    adjustments: rows.map(row => ({
      id: row.uuid,
      kind: row.kind,
      amountCents: row.amount_cents,
      status: row.status,
      needsPayment: row.status === 'pending',
    } satisfies PublicAdjustment)),
  }
}
