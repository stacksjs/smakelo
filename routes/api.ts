import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { createCsrfCookie, csrfCookieToken } from '@stacksjs/defaults/app/Middleware/Csrf.ts'
import { response, route } from '@stacksjs/router'
import { toSvg } from 'ts-qr-codes'
import { businessBySlug, searchBusinessPage } from '../app/Actions/Business/search'
import { mergedListingSlug } from '../app/Actions/Business/listing-redirect'
import { menuAvailabilityEditor, saveMenuAvailability } from '../app/Actions/Merchant/menu-availability'
import { menuFor } from '../app/Actions/Order/menu'
import { isOrderTimeAvailable, orderScheduleFor, orderTimesFor } from '../app/Actions/Order/order-times'
import { normalizePlacementKey, placementAttempt } from '../app/Actions/Order/placement-attempt'
import type { PlacedOrder } from '../app/Actions/Order/place'
import { registerActivityToken } from '../app/Actions/Order/activity-push'
import { confirmAdjustment, listAdjustments, nativeAdjustmentGrant, payAdjustment, quoteAdjustment, requestAdjustment } from '../app/Actions/Order/adjustments'
import { createOrder, ordersForBuyer, quoteOrder, trackOrder, trackRoadRoute, updateTrackedDelivery } from '../app/Actions/Order/api'
import { surplusReservationsForBuyer } from '../app/Actions/Business/surplus'
import { putGroupLines, readGroupOrder, removeGroupLine, renameGroupMember, setGroupStatus, startGroupOrder } from '../app/Actions/Order/group'
import { publishTrackingChange, publishTrackingChangeForStop, trackOrderChanges } from '../app/Actions/Order/tracking-stream'
import { stampDelivered } from '../app/Actions/Order/handoff'
import { buyerThread, courierThread, sendBuyerMessage, sendCourierMessage } from '../app/Actions/Order/messages'
import { addBuyerPhoto, addDropoffPhoto, readOrderPhoto, removeBuyerPhoto, setGuidePhoto } from '../app/Actions/Order/photos'
import type { DineSplit } from '../app/Actions/Dine/bill'
import { freezeDineBill, tableBill } from '../app/Actions/Dine/bill'
import { beginDinePayment, dineBillingConfigured, dinePaymentStatus, receiveDinePaymentWebhook } from '../app/Actions/Dine/billing'
import { marketplaceDineRefunds, recheckDineRefund, requestDineRefund, restaurantDinePayments } from '../app/Actions/Dine/refunds'
import { sessionForToken, tableCodesFor } from '../app/Actions/Dine/tables'
import { addManagedTable, bulkAddManagedTables, changeManagedTable, managedTables, saveManagedTableLayout } from '../app/Actions/Dine/manage-tables'
import { closeEmptyMerchantTab, merchantTabs } from '../app/Actions/Dine/merchant-tabs'
import { advanceOrder, boardFor } from '../app/Actions/Merchant/board'
import { updateHours } from '../app/Actions/Merchant/hours'
import { addManagedPromo, checkoutPromos, managedPromos, updateManagedPromo } from '../app/Actions/Merchant/promos'
import { createCsaPlan, updateCsaPlan } from '../app/Actions/Csa/manage-plans'
import { manageView, updateFulfilment, updateItem, updateKitchenProfile } from '../app/Actions/Merchant/manage'
import { archiveMenuItem, menuItemEditor, saveMenuItem } from '../app/Actions/Merchant/menu-item'
import { readMenuOptions, saveMenuOptions } from '../app/Actions/Merchant/menu-options'
import { allCouriers, consoleFor, openCourierStops, setCourierVehicleModel, setCourierVehicleType, setShift } from '../app/Actions/Courier/console'
import { acceptCourierInvitation, courierInvitationLink, courierInvitations, createCourierInvitation, previewCourierInvitation, revokeCourierInvitation } from '../app/Actions/Courier/invitations'
import { isCourierVehicleType } from '../app/Actions/Courier/vehicle-type'
import { courierPingBatchLimit, recordBatch, recordPing } from '../app/Actions/Courier/pings'
import { dispatchReadyDeliveries, respondToDeliveryOffer } from '../app/Actions/Delivery/dispatch'
import { openDeliveryIssues } from '../app/Actions/Delivery/issues'
import { releaseAssignment } from '../app/Actions/Delivery/release'
import { retryDelivery } from '../app/Actions/Delivery/retry'
import { cancelFailedDelivery, retryDeliveryCancellationPayment } from '../app/Actions/Delivery/cancel'
import { cancellationPaymentForOrder, cancellationPayments, retryCancellationPayment } from '../app/Actions/Order/cancel'
import { readCancellationRefundEvidence } from '../app/Actions/Order/refund'
import { accountState } from '../app/Actions/Account/session'
import { linkVisitorToUser } from '../app/Actions/Visitor/identity'
import { courierCoverage, setCourierMarket } from '../app/Actions/Admin/courier-coverage'
import { listingCursor, listingDetails, listings, saveListingDetails, setHidden } from '../app/Actions/Admin/curation'
import { mergeCandidates, mergeListing } from '../app/Actions/Admin/listing-merge'
import type { Viewer } from '../app/Actions/Account/access'
import { can, canActOnBusiness, canReadStatement, courierFor, viewerFor } from '../app/Actions/Account/access'
import { meState } from '../app/Actions/Account/surfaces'
import { currentLocale, t, translateFor } from '../app/Actions/Locale/translate'
import { dashboardLanguages } from '../config/dashboard'
import { runGuards } from '../app/Actions/Admin/guards'
import { storefrontOrigin } from '../app/Actions/Request/context'
import { claims, decideClaim, submitClaim } from '../app/Actions/Claim/claims'
import { confirmDeliveryAddress } from '../app/Actions/Customer/address-confirmation'
import { addressesFor, removeAddress, saveAddress } from '../app/Actions/Customer/addresses'
import { confirmPayment, nativeOrderPayment, paymentNotice, preparePayment } from '../app/Actions/Payment/checkout'
import { readNativePayment, signNativePayment } from '../app/Actions/Payment/native-handoff'
import { receiveOrderPaymentWebhook } from '../app/Actions/Payment/order-webhook'
import { connectTransferBalance } from '../app/Actions/Payment/connect-transfer-balance'
import { pendingDestinationSettlements, recheckDestinationSettlement } from '../app/Actions/Payment/destination-settlement'
import { merchantConnectAccess, merchantConnectStatus, startMerchantConnect } from '../app/Actions/Payment/merchant-connect'
import { pendingWalletTransfers, recheckWalletTransfer } from '../app/Actions/Payment/wallet-transfer'
import { beginShareCheckout, receiveShareBillingWebhook, shareBillingConfigured, shareCheckoutStatus } from '../app/Actions/Csa/billing'
import { changeBilledMembership } from '../app/Actions/Csa/billing-state'
import { marketplacePackingHolds, recordCsaBoxHandoff } from '../app/Actions/Csa/boxes'
import { join, membershipsFor, plansFor, seasonFor, setMembershipState, updateMembershipAddress } from '../app/Actions/Csa/membership'
import { favoritesFor, toggleFavorite } from '../app/Actions/Favorite/favorites'
import { subscribe } from '../app/Actions/Subscriber/subscribe'
import { reviewPathFor } from '../app/Actions/Review/link'
import { orderRating, pendingRatePath, rateOrder } from '../app/Actions/Review/order-rating'
import { respondToReview, reviewsFor, statsFor, submitReview, voteOnReview } from '../app/Actions/Review/write'
import type { PartyType } from '../app/Actions/Money/statements'
import { ledgerCurrency, outstandingBalances, recordPayout, statementCursor, statementFor } from '../app/Actions/Money/statements'
import { settleCourierTransfer } from '../app/Actions/Courier/transfer'
import { registerPlatformExtensionRoutes } from './platform-extensions'

/**
 * Tipami's JSON API, mounted under `/api` and answered by the API process.
 *
 * These call the same functions the server-rendered pages do, so a client and
 * a page cannot drift apart on what counts as open, near, or orderable.
 */

route.get('/csrf', async (request: Request) => {
  const token = csrfCookieToken(request)
  const cookie = createCsrfCookie(request, /^[a-f0-9]{64}$/.test(token) ? token : undefined)
  // The public storefront can terminate TLS at the gateway before reaching this listener.
  const secure = storefrontOrigin().startsWith('https://') && !cookie.endsWith('; Secure')
  // Native HTTP sessions may already have this cookie without exposing their cookie jar to JavaScript.
  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'private, no-store',
      'Set-Cookie': secure ? `${cookie}; Secure` : cookie,
    },
  })
})

/** `GET /api/businesses?lat=&lng=&radius=&q=&type=&open_now=&partners_only=&fulfilment=&sort=&limit=&offset=` */
route.get('/businesses', async (request: any) => {
  const number = (value: unknown): number | undefined => {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }

  const flag = (value: unknown): boolean => value === '1' || value === 'true'
  const csv = (value: unknown): string[] | undefined => {
    const raw = String(value ?? '').trim()
    if (!raw)
      return undefined
    return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  }
  const fulfilment = request?.query?.fulfilment
  const openNow = request?.query?.open_now

  const page = await searchBusinessPage({
    latitude: number(request?.query?.lat),
    longitude: number(request?.query?.lng),
    radiusMeters: number(request?.query?.radius),
    q: request?.query?.q ? String(request.query.q) : undefined,
    type: request?.query?.type ? String(request.query.type) : undefined,
    openNow: openNow === 'confirmed' ? openNow : flag(openNow),
    partnersOnly: flag(request?.query?.partners_only),
    fulfilment: fulfilment === 'delivery' || fulfilment === 'pickup' || fulfilment === 'dinein' ? fulfilment : undefined,
    dietary: csv(request?.query?.dietary),
    excludeAllergens: csv(request?.query?.exclude_allergens),
    maxPriceTier: number(request?.query?.max_price_tier),
    minRating: number(request?.query?.min_rating),
    maxEtaMinutes: number(request?.query?.max_eta),
    hasPromo: flag(request?.query?.has_promo) || undefined,
    localsOnly: flag(request?.query?.locals_only) || undefined,
    rescueOnly: flag(request?.query?.rescue_only) || flag(request?.query?.rescue) || undefined,
    sort: request?.query?.sort as 'distance' | 'rating' | 'name' | 'recommended' | undefined,
    limit: number(request?.query?.limit),
    offset: number(request?.query?.offset),
  })

  return response.json({ ...page, count: page.data.length })
})

/** `GET /api/businesses/{slug}` - one business with hours, menu and reviews. */
route.get('/businesses/{slug}', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? request?.params?.slug ?? '')
  const found = await businessBySlug(slug)

  if (!found) {
    const destination = await mergedListingSlug(slug)
    if (destination) {
      const url = new URL(request.url)
      return new Response(null, {
        status: 308,
        headers: { Location: `/api/businesses/${encodeURIComponent(destination)}${url.search}`, 'Cache-Control': 'no-store' },
      })
    }
    return response.json({ message: `No business with slug "${slug}".` }, 404)
  }

  return response.json({ data: found })
})

/**
 * The menu for one business, with modifier groups.
 *
 * `GET /api/businesses/{slug}/menu`
 *
 * Separate from the business endpoint because the ordering screen needs the
 * groups and options, and the browse screens never do. Sending them everywhere
 * would triple a payload most callers throw away.
 */
route.get('/businesses/{slug}/menu', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? request?.params?.slug ?? '')
  const value = new URL(request.url).searchParams.get('scheduledFor')
  const now = new Date()
  const headers = { 'Cache-Control': 'no-store' }
  if (value !== null) {
    const schedule = await orderScheduleFor(slug)
    if (!schedule || !isOrderTimeAvailable(schedule, value, now))
      return Response.json({ code: 'order_time_unavailable', message: t('checkout.order_time_unavailable') }, { status: 422, headers })
  }

  const menu = await menuFor(slug, value === null ? now : new Date(value))

  if (!menu)
    return response.json({ message: `No business with slug "${slug}".` }, 404)

  return Response.json({ data: menu }, { headers })
})

/** The promo codes a restaurant lists at checkout, that work today. */
route.get('/businesses/{slug}/promos', async (request: any) => {
  const data = await checkoutPromos(String(request?.getParam?.('slug') ?? request?.params?.slug ?? ''))
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'no-store' } })
    : response.json({ message: t('promos.missing_business') }, 404)
})

/** Live scheduling options, before the buyer provides a delivery address. */
route.get('/businesses/{slug}/order-times', async (request: any) => {
  const times = await orderTimesFor(String(request?.getParam?.('slug') ?? request?.params?.slug ?? ''))
  return response.json({ data: times }, { headers: { 'Cache-Control': 'no-store' } })
})

/**
 * Place an order.
 *
 * `POST /api/orders`
 *
 * The body names what was chosen; every price is looked up server-side.
 */
route.post('/orders', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  // Resolve the buyer from the signed-in session or the guest browser token.
  const result = await createOrder({ ...body, visitorToken: visitorOf(request) }, await signedInUserId(request))

  if (!result.ok)
    return Response.json({ message: result.reason, code: 'code' in result ? result.code : undefined }, {
      status: 'code' in result && result.code === 'order_attempt_conflict' ? 409 : 422,
      headers: privateOrderHeaders,
    })

  return orderReceipt(result)
})

const privateOrderHeaders = { 'Cache-Control': 'private, no-store' }

/**
 * Group orders: one order that several people fill.
 *
 * `POST /api/groups` starts one at a restaurant. Everything else is keyed on
 * its code, which is what the shared link carries, and on who is asking: a
 * member changes their own lines, and only the person who started the group
 * removes anybody else's, stops additions or calls it off. Checking it out is
 * `POST /api/orders` with `groupCode`, like any other order.
 */
function groupViewer(request: any) {
  return signedInUserId(request).then(userId => ({ visitorToken: visitorOf(request), userId }))
}

function groupReply(result: Awaited<ReturnType<typeof readGroupOrder>>, created = false): Response {
  return result.ok
    ? Response.json({ data: result.data }, { status: created ? 201 : 200, headers: privateOrderHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateOrderHeaders })
}

route.post('/groups', async (request: any) => {
  return groupReply(await startGroupOrder(await groupViewer(request), await request.all()), true)
}).rateLimit(10, 'minute')

route.get('/groups/{code}', async (request: any) => {
  const business = new URL(request.url).searchParams.get('business') ?? ''
  return groupReply(await readGroupOrder(request.getParam('code'), business, await groupViewer(request)))
})

// No limit by address here: a group order is twenty people behind one office
// connection. Each member is paced on their own, in `putGroupLines`.
route.post('/groups/{code}/lines', async (request: any) => {
  return groupReply(await putGroupLines(request.getParam('code'), await groupViewer(request), await request.all()))
})

route.post('/groups/{code}/name', async (request: any) => {
  return groupReply(await renameGroupMember(request.getParam('code'), await groupViewer(request), await request.all()))
})

route.post('/groups/{code}/lines/{id}/remove', async (request: any) => {
  return groupReply(await removeGroupLine(request.getParam('code'), Number(request.getParam('id')), await groupViewer(request)))
})

route.post('/groups/{code}/status', async (request: any) => {
  const wanted = (await request.all())?.status
  if (wanted !== 'open' && wanted !== 'locked' && wanted !== 'cancelled')
    return Response.json({ message: t('group_order.missing') }, { status: 422, headers: privateOrderHeaders })

  return groupReply(await setGroupStatus(request.getParam('code'), await groupViewer(request), wanted))
})

function orderReceipt({ orderId, trackingToken, fulfilment, scheduledFor, timeZone, pricing, currency, replayed, walletPaymentExpiresAt }: PlacedOrder): Response {
  return Response.json({ data: { orderId, trackingToken, fulfilment, scheduledFor, timeZone, pricing, currency, walletPaymentExpiresAt } }, {
    status: replayed ? 200 : 201,
    headers: privateOrderHeaders,
  })
}

/** Recover the result of a submitted checkout after browser navigation. */
route.get('/orders/attempts/{key}', async (request: any) => {
  const key = normalizePlacementKey(request?.getParam?.('key'))
  const result = key && await placementAttempt(key, { visitorToken: visitorOf(request), userId: await signedInUserId(request) })

  if (!result || result === 'conflict')
    return Response.json({ message: t('checkout.attempt_not_found') }, { status: 404, headers: privateOrderHeaders })

  return orderReceipt(result)
})

/**
 * Quote an order without placing it.
 *
 * `POST /api/orders/quote`
 *
 * The checkout screen needs the fees before anyone commits, and it must be the
 * same arithmetic that will run on submit, not a second implementation in the
 * browser that drifts from it.
 */
route.post('/orders/quote', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const quote = await quoteOrder({ ...body, visitorToken: visitorOf(request) }, await signedInUserId(request))

  if (!quote.ok)
    return Response.json({ message: quote.reason, code: 'code' in quote ? quote.code : undefined }, { status: 422, headers: privateOrderHeaders })

  return Response.json({ data: quote.pricing }, { headers: privateOrderHeaders })
})

/**
 * An order's public status, by tracking token.
 *
 * `GET /api/orders/track/{token}`
 *
 * Keyed on the token rather than the order id so a customer can watch their
 * order without an account, and cannot watch anybody else's by counting.
 */
route.get('/orders/track/{token}', async (request: any) => {
  const token = String(request?.getParam?.('token') ?? request?.params?.token ?? '')
  const tracked = await trackOrder(token, { visitorToken: visitorOf(request), userId: await signedInUserId(request) })

  if (!tracked)
    return Response.json({ message: 'No order with that tracking code.' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } })

  return Response.json({ data: tracked }, { headers: { 'Cache-Control': 'private, no-store' } })
})

/**
 * `POST /api/orders/track/{token}/delivery` - the buyer corrects what the
 * courier was told: which door, how to hand it over, a number to call.
 */
route.post('/orders/track/{token}/delivery', async (request: any) => {
  const result = await updateTrackedDelivery(
    String(request.getParam('token') ?? ''),
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: result.data }, { headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
})

/**
 * `POST /api/orders/track/{token}/activity` - the iPhone app leaves the push
 * token of the order's Live Activity, so the lock screen keeps up with the
 * order while the app is closed. Sent again whenever Apple replaces it.
 */
route.post('/orders/track/{token}/activity', async (request: any) => {
  const result = await registerActivityToken(
    String(request.getParam('token') ?? ''),
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: { ok: true } }, { headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
})

/**
 * Rating an order that has arrived.
 *
 * `GET /api/orders/track/{token}/rating` is what there is to rate, or what was
 * said. `POST` saves the buyer's answers about the courier, the restaurant and
 * each dish, once. Both are the buyer's alone: the tracking code names the
 * order, and the browser or account that placed it has to be the one asking.
 */
route.get('/orders/track/{token}/rating', async (request: any) => {
  const result = await orderRating(String(request.getParam('token') ?? ''), { visitorToken: visitorOf(request), userId: await signedInUserId(request) })
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: result.data }, { headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
})

route.post('/orders/track/{token}/rating', async (request: any) => {
  const result = await rateOrder(
    String(request.getParam('token') ?? ''),
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
})

/**
 * The buyer and the courier, writing to each other while it is on its way.
 *
 * `GET` and `POST /api/orders/track/{token}/messages`. The buyer's side: the
 * tracking code says which order, the browser or account that placed it says
 * who. Reading the thread marks the courier's lines as seen.
 */
route.get('/orders/track/{token}/messages', async (request: any) => {
  const result = await buyerThread(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)))

  return result.ok
    ? Response.json({ data: result.data }, { headers: privateOrderHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateOrderHeaders })
})

route.post('/orders/track/{token}/messages', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await sendBuyerMessage(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)), body?.body)

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateOrderHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateOrderHeaders })
})

/**
 * Photographs on an order.
 *
 * `POST /api/orders/track/{token}/photos` takes one file in the field `photo`
 * and a `kind`: `instruction` (the buyer shows the courier the door) or `dish`
 * (the buyer's picture of the food, once it has arrived). `DELETE
 * .../photos/{uuid}` takes one of the buyer's own back. See photos.ts for who
 * may add what, and when.
 */
route.post('/orders/track/{token}/photos', async (request: any) => {
  const upload = await uploadedPhoto(request)
  const result = await addBuyerPhoto(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)), upload.kind, upload.bytes)

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateOrderHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateOrderHeaders })
})

route.delete('/orders/track/{token}/photos/{uuid}', async (request: any) => {
  const result = await removeBuyerPhoto(
    String(request.getParam('token') ?? ''),
    buyerOf(request, await signedInUserId(request)),
    String(request.getParam('uuid') ?? ''),
  )

  return result.ok
    ? Response.json({ data: result.data }, { headers: privateOrderHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateOrderHeaders })
})

/** `POST /api/orders/track/{token}/guide-photo` - keep the courier's photograph to show the next courier the spot. */
route.post('/orders/track/{token}/guide-photo', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await setGuidePhoto(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)), body?.save)

  return result.ok
    ? Response.json({ data: result.data }, { headers: privateOrderHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateOrderHeaders })
})

/**
 * A photograph's bytes.
 *
 * `GET /api/orders/photos/{uuid}`. Private to the people the photograph is
 * for, and answered the same way for "not yours" and "no such photograph". A
 * dish under a published review is the one kind anybody may fetch and keep.
 */
route.get('/orders/photos/{uuid}', async (request: any) => {
  const viewer = await viewerOf(request)
  const courier = await courierFor(viewer)
  const photo = await readOrderPhoto(String(request.getParam('uuid') ?? ''), {
    ...buyerOf(request, viewer?.id ?? null),
    courierId: courier?.id ?? null,
    merchant: can(viewer, 'business.board') ? viewer : null,
    deliveryOrderId: Number(request.query?.delivery),
  })

  if (!photo.ok)
    return Response.json({ message: 'No such photograph.' }, { status: 404, headers: privateOrderHeaders })

  return new Response(photo.bytes as unknown as BodyInit, {
    headers: {
      'Content-Type': photo.mime,
      'Content-Length': String(photo.bytes.length),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': photo.public ? 'public, max-age=86400' : 'private, no-store',
    },
  })
})

/**
 * Changing an order after it was placed: a larger tip, a switch to priority,
 * something added, another address.
 *
 * `GET  /api/orders/track/{token}/adjustments`               what was changed and what still can be
 * `POST /api/orders/track/{token}/adjustments/quote`         what a change would cost
 * `POST /api/orders/track/{token}/adjustments`               make it
 * `POST /api/orders/track/{token}/adjustments/{id}/pay`      the payment for a change to a paid order
 * `POST /api/orders/track/{token}/adjustments/{id}/confirm`  the provider is asked whether it was paid
 *
 * The tracking code says which order and the buyer's own tokens say whose, as
 * for the delivery details above. Every number in every answer is the server's.
 */
const orderChangeHeaders = { 'Cache-Control': 'private, no-store' }

async function orderChangeBuyer(request: any) {
  return { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
}

route.get('/orders/track/{token}/adjustments', async (request: any) => {
  const data = await listAdjustments(String(request.getParam('token') ?? ''), await orderChangeBuyer(request))
  return data
    ? Response.json({ data }, { headers: orderChangeHeaders })
    : Response.json({ message: t('order_changes.missing') }, { status: 404, headers: orderChangeHeaders })
})

route.post('/orders/track/{token}/adjustments/quote', async (request: any) => {
  const result = await quoteAdjustment(
    String(request.getParam('token') ?? ''),
    await orderChangeBuyer(request),
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  return result.ok
    ? Response.json({ data: result.quote }, { headers: orderChangeHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: orderChangeHeaders })
})

route.post('/orders/track/{token}/adjustments', async (request: any) => {
  const result = await requestAdjustment(
    String(request.getParam('token') ?? ''),
    await orderChangeBuyer(request),
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  return result.ok
    ? Response.json({ data: { adjustment: result.adjustment, quote: result.quote } }, { status: 201, headers: orderChangeHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: orderChangeHeaders })
})

route.post('/orders/track/{token}/adjustments/{id}/pay', async (request: any) => {
  const setup = await payAdjustment(String(request.getParam('token') ?? ''), await orderChangeBuyer(request), String(request.getParam('id') ?? ''))
  return setup
    ? Response.json({ data: setup }, { headers: orderChangeHeaders })
    : Response.json({ message: t('order_changes.missing') }, { status: 404, headers: orderChangeHeaders })
})

/**
 * `POST .../adjustments/{id}/native` - the app pays for a change in the same
 * payment page as its orders, through a link signed for this change alone.
 */
route.post('/orders/track/{token}/adjustments/{id}/native', async (request: any) => {
  const result = await nativeAdjustmentGrant(String(request.getParam('token') ?? ''), await orderChangeBuyer(request), String(request.getParam('id') ?? ''))
  if (!result)
    return Response.json({ message: t('order_changes.missing') }, { status: 404, headers: orderChangeHeaders })
  if (result.state === 'complete')
    return Response.json({ data: { state: 'complete' } }, { headers: orderChangeHeaders })
  const token = signNativePayment(result.grant)
  return token
    ? Response.json({ data: { state: 'payment', path: `/payment/native#${token}` } }, { headers: orderChangeHeaders })
    : Response.json({ message: t('order_changes.provider_unavailable') }, { status: 503, headers: orderChangeHeaders })
})

route.post('/orders/track/{token}/adjustments/{id}/confirm', async (request: any) => {
  const result = await confirmAdjustment(String(request.getParam('token') ?? ''), await orderChangeBuyer(request), String(request.getParam('id') ?? ''))
  return result.ok
    ? Response.json({ data: { ok: true } }, { headers: orderChangeHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: orderChangeHeaders })
})

route.get('/orders/track/{token}/route', async (request) => {
  const result = await trackRoadRoute(String(request.getParam('token') ?? ''))
  const headers = { 'Cache-Control': 'private, no-store' }
  return result
    ? Response.json({ data: result.route }, { headers })
    : Response.json({ message: 'No order with that tracking code.' }, { status: 404, headers })
})

route.get('/orders/tracking/events', async (request) => {
  const token = request.header('x-tracking-code') ?? ''
  const stream = await trackOrderChanges(token, request.signal)
  return stream ?? Response.json({ message: 'No order with that tracking code.' }, {
    status: 404, headers: { 'Cache-Control': 'private, no-store' },
  })
})

/** A receipt QR opens the public review form without carrying the order token. */
route.get('/orders/track/{token}/review-code', async (request: any) => {
  const token = String(request?.getParam?.('token') ?? '')
  const order = await trackOrder(token)

  if (!order?.reviewPath)
    return response.json({ message: 'No review code for that order.' }, 404)

  const link = new URL(order.reviewPath, storefrontOrigin())
  const svg = toSvg(link.href, { size: 176, margin: 2 })

  return new Response(svg, {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  })
})

/**
 * Resolve a scanned table code.
 *
 * `GET /api/table-sessions/{token}`
 *
 * Scans use the printed token. Merchant table management uses numeric IDs.
 *
 * Opens a tab if the table has none. Scanning is what opens a tab: asking
 * someone to press "start a tab" after they have already scanned the code is a
 * step that exists only in the data model.
 */
route.get('/table-sessions/{token}', async (request: any) => {
  const token = String(request?.getParam?.('token') ?? request?.params?.token ?? '')
  const session = await sessionForToken(token)

  if (!session)
    return response.json({ message: 'That code does not match a table.' }, 404)

  const bill = session.tab.status === 'awaiting_payment' ? await tableBill(token, session.tab.id) : null
  return Response.json({ data: { ...session, bill, testCheckout: dineBillingConfigured() } }, { headers: privatePaymentHeaders })
})

/** Begin the payment stage for a table whose rounds have all been served. */
route.post('/tabs/{id}/bill', async (request: any) => {
  const tabId = Number(request?.getParam?.('id') ?? 0)
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const requested = body?.split
  let split: DineSplit | undefined
  if (requested?.mode === 'single_payer')
    split = { mode: 'single_payer' }
  else if (requested?.mode === 'even')
    split = { mode: 'even', diners: requested.diners }
  else if (requested?.mode === 'by_item' && Array.isArray(requested.assignments)
    && requested.assignments.every((item: any) => Number.isSafeInteger(item?.itemId) && Number.isSafeInteger(item?.diner)))
    split = { mode: 'by_item', diners: requested.diners, assignments: requested.assignments }

  if (!split)
    return Response.json({ reason: 'invalid_split' }, { status: 422, headers: privatePaymentHeaders })
  if (!dineBillingConfigured())
    return Response.json({ reason: 'billing_unavailable' }, { status: 503, headers: privatePaymentHeaders })

  const result = await freezeDineBill(String(body?.tableCode ?? ''), tabId, split)
  return Response.json(result.ok ? { data: result.bill } : { reason: result.reason }, {
    status: result.ok ? 200 : result.reason === 'table_not_found' ? 404 : 422,
    headers: privatePaymentHeaders,
  })
})

route.post('/tabs/{id}/bill/status', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const bill = await tableBill(String(body?.tableCode ?? ''), Number(request?.getParam?.('id') ?? 0))
  const known = bill && bill.reference === body?.reference
  return Response.json(known ? { data: bill } : { reason: 'table_not_found' }, {
    status: known ? 200 : 404, headers: privatePaymentHeaders,
  })
})

route.post('/tabs/{id}/shares/{number}/checkout', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await beginDinePayment(
    String(body?.tableCode ?? ''),
    Number(request?.getParam?.('id') ?? 0),
    Number(request?.getParam?.('number') ?? 0),
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
    currentLocale(),
  )
  return Response.json(result.checkoutUrl ? { data: { checkoutUrl: result.checkoutUrl } } : { reason: result.reason }, {
    status: result.status, headers: privatePaymentHeaders,
  })
})

route.get('/dine-checkout/{reference}', async (request: any) => {
  const result = await dinePaymentStatus(String(request?.getParam?.('reference') ?? ''), {
    visitorToken: visitorOf(request), userId: await signedInUserId(request),
  })
  return Response.json(result ? { data: result } : { reason: 'share_unavailable' }, {
    status: result ? 200 : 404, headers: privatePaymentHeaders,
  })
})

route.post('/dine/billing/webhook', receiveDinePaymentWebhook).skipCsrf()

/**
 * Who is asking, and whether they may.
 *
 * Every operator route goes through these two. The comment this replaces said
 * the merchant board was "unauthenticated, and that is a demo decision rather
 * than a design one: there are no merchant accounts here... A real deployment
 * puts this behind the team that owns the business." There are accounts now,
 * and this is that team check.
 *
 * A refusal is 401 when nobody is signed in and 403 when somebody is, because
 * those are different problems: one is answered by signing in and the other
 * never is.
 */
/** Who is asking, as the buyer of an order would be recognised: their browser's token and their account. */
function buyerOf(request: any, userId: number | null): { visitorToken: string, userId: number | null } {
  return { visitorToken: visitorOf(request), userId }
}

/**
 * The one file a photo upload carries, as bytes, with the `kind` beside it.
 *
 * Read from the request's own form data. Nothing here looks at the file's name
 * or declared type: photos.ts decides what it is from the bytes.
 */
async function uploadedPhoto(request: any): Promise<{ bytes: Uint8Array | null, kind: string }> {
  try {
    const form = typeof request?.formData === 'function' ? await request.formData() : null
    const file = form?.get('photo')
    const kind = String(form?.get('kind') ?? '')
    if (file && typeof file !== 'string' && typeof file.arrayBuffer === 'function')
      return { bytes: new Uint8Array(await file.arrayBuffer()), kind }
    return { bytes: null, kind }
  }
  catch {
    return { bytes: null, kind: '' }
  }
}

async function viewerOf(request: any): Promise<Viewer | null> {
  return await viewerFor(await signedInUserId(request))
}

function signedInUserId(request: Pick<Request, 'headers'>): Promise<number | null> {
  return userIdFromBearer(request.headers.get('authorization') ?? '')
}

/** Whether the courier in the path is the courier this user is. */
async function isThisCourier(viewer: Viewer | null, courierId: number): Promise<boolean> {
  const courier = await courierFor(viewer)

  return courier ? courier.id === Number(courierId) : false
}

/** Which business an order was placed at, for gating the board's actions. */
async function businessSlugForOrder(orderId: number): Promise<string | null> {
  const { db } = await import('@stacksjs/database')

  const order = await db.selectFrom('orders')
    .where('id', '=', Number(orderId))
    .select(['business_id'])
    .executeTakeFirst() as { business_id: number } | undefined

  if (!order)
    return null

  const business = await db.selectFrom('businesses')
    .where('id', '=', Number(order.business_id))
    .select(['slug'])
    .executeTakeFirst() as { slug: string } | undefined

  return business ? String(business.slug) : null
}

function refuse(viewer: Viewer | null) {
  return viewer
    ? response.json({ message: 'That is not yours to do.' }, 403)
    : response.json({ message: 'Sign in first.' }, 401)
}

/**
 * The merchant's orders board.
 *
 * `GET /api/merchant/{slug}/board`
 *
 * Behind the team that owns the business, which is what the comment here used
 * to say a real deployment would do.
 */
route.get('/merchant/{slug}/board', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? request?.params?.slug ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)

  const board = await boardFor(slug)

  if (!board)
    return response.json({ message: `No business with slug "${slug}".` }, 404)

  return Response.json({ data: board }, { headers: privateOrderHeaders })
})

/**
 * Move an order along the kitchen's part of the lifecycle.
 *
 * `POST /api/merchant/orders/{id}/status`
 */
route.post('/merchant/orders/{id}/status', async (request: any) => {
  const orderId = Number(request?.getParam?.('id') ?? request?.params?.id ?? 0)
  const viewer = await viewerOf(request)
  const slug = await businessSlugForOrder(orderId)

  if (!viewer || !slug || !await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await advanceOrder(orderId, String(body?.status ?? ''), viewer.id)

  if (!result.ok)
    return response.json({ message: result.code === 'tab_closed' ? t('kitchen.cancel_tab_closed') : result.reason }, 422)

  await publishTrackingChange(orderId)
  return response.json({ data: { orderId, status: result.status } })
})

/**
 * The courier console.
 *
 * `GET /api/courier/{id}/console` and `GET /api/couriers-list`
 *
 * A courier is a person rather than a business, so this resolves through
 * `couriers.user_id` rather than a team: the id in the path must be the
 * courier the caller is. The roster stays available to operations, which is
 * the one caller with a reason to see couriers it is not.
 */
route.get('/couriers-list', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'earnings.read.all'))
    return refuse(viewer)

  return response.json({ data: await allCouriers() })
})

route.get('/courier/{id}/console', async (request: any) => {
  const id = Number(request?.getParam?.('id') ?? request?.params?.id ?? 0)
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const data = await consoleFor(id)

  if (!data)
    return response.json({ message: 'No such courier.' }, 404)

  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

/**
 * `POST /api/courier/{id}/vehicle` - what kind of vehicle it is, which picks
 * the route a buyer is shown, or `vehicleModel`, the words a buyer will look
 * for at the kerb.
 */
route.post('/courier/{id}/vehicle', async (request) => {
  const id = Number(request.getParam('id'))
  const viewer = await viewerOf(request)

  if (!viewer || !await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = await request.all()
  if (typeof body?.vehicleModel === 'string' && body.vehicleType === undefined) {
    const vehicleModel = await setCourierVehicleModel(id, viewer.id, body.vehicleModel)
    return vehicleModel === null
      ? response.json({ message: t('courier.no_such_courier') }, 404)
      : response.json({ data: { vehicleModel } })
  }

  if (!isCourierVehicleType(body?.vehicleType))
    return response.json({ message: t('courier.vehicle_required') }, 422)

  if (!await setCourierVehicleType(id, viewer.id, body.vehicleType))
    return response.json({ message: t('courier.no_such_courier') }, 404)

  return response.json({ data: { vehicleType: body.vehicleType } })
})

/**
 * The courier's proof of where they left it.
 *
 * `POST /api/courier/{id}/stops/{stopId}/photo`, one file in the field
 * `photo`, for the drop-off they are serving.
 */
route.post('/courier/{id}/stops/{stopId}/photo', async (request: any) => {
  const id = Number(request.getParam('id'))
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const result = await addDropoffPhoto(id, Number(request.getParam('stopId')), (await uploadedPhoto(request)).bytes)

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateOrderHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateOrderHeaders })
})

/** The courier's side of the thread with the buyer of an order they are carrying. */
route.get('/courier/{id}/orders/{orderId}/messages', async (request: any) => {
  const id = Number(request.getParam('id'))
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const result = await courierThread(id, Number(request.getParam('orderId')))
  return result.ok
    ? Response.json({ data: result.data }, { headers: privateOrderHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateOrderHeaders })
})

route.post('/courier/{id}/orders/{orderId}/messages', async (request: any) => {
  const id = Number(request.getParam('id'))
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await sendCourierMessage(id, Number(request.getParam('orderId')), body?.body)
  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateOrderHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateOrderHeaders })
})

/** `POST /api/courier/{id}/shift` */
route.post('/courier/{id}/shift', async (request: any) => {
  const id = Number(request?.getParam?.('id') ?? request?.params?.id ?? 0)
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await setShift(id, Boolean(body?.online))

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { status: result.status } })
})

/** `POST /api/delivery-offers/{id}/respond` */
route.post('/delivery-offers/{id}/respond', async (request: any) => {
  const offerId = Number(request?.getParam?.('id') ?? request?.params?.id ?? 0)
  const viewer = await viewerOf(request)
  const courier = await courierFor(viewer)

  if (!courier)
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  if (typeof body?.accept !== 'boolean')
    return response.json({ message: 'Choose whether to accept or decline this offer.' }, 422)

  const result = await respondToDeliveryOffer(offerId, courier.id, body.accept)
  if (!result)
    return response.json({ message: 'Delivery offer not found.' }, 404)

  if (!result.ok)
    return response.json({ message: result.reason }, 409)

  await publishTrackingChange(result.orderId)
  return response.json({ data: { accepted: body.accept } })
})

/**
 * Advance a stop.
 *
 * `POST /api/courier/stops/{id}/{action}` where action is start, complete or
 * fail. These wrap the framework's own tracking functions, which own the order
 * status, the events and the pickup-versus-dropoff distinction.
 */
route.post('/courier/stops/{id}/{action}', async (request: any) => {
  const stopId = Number(request?.getParam?.('id') ?? 0)
  const action = String(request?.getParam?.('action') ?? '')
  const viewer = await viewerOf(request)
  const courier = await courierFor(viewer)

  if (!courier)
    return refuse(viewer)

  if (!['start', 'complete', 'fail'].includes(action))
    return response.json({ message: 'Action must be start, complete or fail.' }, 422)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const { shippings } = await import('@stacksjs/commerce')
  const { tracking } = shippings

  const result = await db.transaction(async () => {
    if (action !== 'start') {
      const [previous] = await db.unsafe(`
        SELECT stop.* FROM delivery_stops AS stop
        JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
        WHERE stop.id = ? AND route.courier_id = ? AND stop.status = ?
      `, [stopId, courier.id, action === 'complete' ? 'completed' : 'failed']).execute() as Array<Record<string, unknown>>

      if (previous)
        return { reply: response.json({ data: previous }), dispatch: false }
    }

    const [current] = await openCourierStops(courier.id)
    if (!current || current.id !== stopId)
      return { reply: refuse(viewer), dispatch: false }

    const routeId = Number(current.delivery_route_id)
    if (current.type === 'dropoff' && action !== 'fail' && current.order_id != null) {
      const incompletePickup = await db.selectFrom('delivery_stops')
        .where('delivery_route_id', '=', routeId)
        .where('order_id', '=', Number(current.order_id))
        .where('type', '=', 'pickup')
        .where('status', '<>', 'completed')
        .select('id')
        .executeTakeFirst()

      if (incompletePickup)
        return { reply: response.json({ message: t('courier.pickup_required') }, 422), dispatch: false }
    }

    if (action === 'start') {
      if (current.status !== 'pending')
        return { reply: response.json({ message: 'This stop is already underway.' }, 422), dispatch: false }

      const stop = await tracking.startStop(stopId)
      if (!stop)
        return { reply: response.json({ message: 'No such stop.' }, 404), dispatch: false }

      // Tracking pings can update the ETA once the courier sets off on the pickup.
      if (current.type === 'pickup')
        await tracking.startRoute(routeId)

      return { reply: response.json({ data: stop }), orderId: current.order_id, dispatch: false }
    }

    if (action === 'complete') {
      if (current.status === 'pending')
        return { reply: response.json({ message: 'Start the stop before completing it.' }, 422), dispatch: false }

      const stop = await tracking.completeStop(stopId, String(body?.notes ?? '') || undefined)
      if (!stop)
        return { reply: response.json({ message: 'No such stop.' }, 404), dispatch: false }
      if (current.type === 'dropoff' && current.order_id != null) {
        await recordCsaBoxHandoff(Number(current.order_id))
        await stampDelivered(Number(current.order_id))
      }

      return { reply: response.json({ data: stop }), orderId: current.order_id, dispatch: current.type === 'dropoff' }
    }

    const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''
    if (!reason || reason.length > 240)
      return { reply: response.json({ message: t('courier.stop_reason_required') }, 422), dispatch: false }

    if (current.type === 'pickup' && current.order_id != null) {
      await db.updateTable('delivery_stops').set({ status: 'skipped' })
        .where('delivery_route_id', '=', routeId)
        .where('order_id', '=', Number(current.order_id))
        .where('type', '=', 'dropoff')
        .where('status', '=', 'pending')
        .execute()
    }

    const stop = await tracking.failStop(stopId, reason)
    if (!stop)
      return { reply: response.json({ message: 'No such stop.' }, 404), dispatch: false }

    return { reply: response.json({ data: stop }), orderId: current.order_id, dispatch: true }
  }, sqliteWriteOptions())

  if (result.dispatch)
    await dispatchReadyDeliveries()

  await publishTrackingChange(result.orderId == null ? null : Number(result.orderId))
  return result.reply
})

/**
 * Statements.
 *
 * `GET /api/money/{partyType}/{id}` and `GET /api/money/balances`
 *
 * Every figure is a sum over the ledger, never recomputed from orders: one
 * place decides what a party is owed, and every screen reads it.
 * For the next page, pass the selected currency and the returned nextCursor as before.
 */
route.get('/money/balances', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'earnings.read.all'))
    return refuse(viewer)

  return Response.json({ data: await outstandingBalances() }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/money/{partyType}/{id}', async (request: any) => {
  const partyType = String(request?.getParam?.('partyType') ?? '')
  const partyId = Number(request?.getParam?.('id') ?? 0)

  if (!['business', 'courier', 'platform', 'tax'].includes(partyType))
    return response.json({ message: 'Party must be business, courier, platform or tax.' }, 422)

  const viewer = await viewerOf(request)

  if (!await canReadStatement(viewer, partyType, partyId))
    return refuse(viewer)

  const requestedCurrency = request?.query?.currency
  const currency = ledgerCurrency(requestedCurrency)
  if (!Number.isSafeInteger(partyId) || partyId < 0 || (requestedCurrency !== undefined && !currency))
    return response.json({ message: t('earnings.payout_error_invalid') }, 422)

  const requestedCursor = request?.query?.before
  const before = statementCursor(requestedCursor)
  if (requestedCursor !== undefined && (!before || !currency))
    return response.json({ message: t('earnings.invalid_cursor') }, 422)

  const statement = await statementFor(partyType as PartyType, partyId, currency, before)

  if (!statement)
    return response.json({ message: t('earnings.no_statement') }, 404)

  return Response.json({ data: statement }, { headers: { 'Cache-Control': 'private, no-store' } })
})

/** `POST /api/money/{partyType}/{id}/payout` */
route.post('/money/{partyType}/{id}/payout', async (request: any) => {
  const partyType = String(request?.getParam?.('partyType') ?? '')
  const partyId = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)

  if (!can(viewer, 'payouts.record'))
    return refuse(viewer)
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  if (partyType !== 'business' && partyType !== 'courier')
    return response.json({ message: t('earnings.payout_error_party') }, 422)

  if (typeof body?.amountCents !== 'number' || (body.currency !== undefined && typeof body.currency !== 'string')
    || (body.requestId !== undefined && typeof body.requestId !== 'string'))
    return response.json({ message: t('earnings.payout_error_invalid') }, 422)

  if (partyType === 'courier') {
    const transfer = await settleCourierTransfer(partyId, body.amountCents, ledgerCurrency(body.currency), body.requestId?.toLowerCase())
    const headers = { 'Cache-Control': 'private, no-store' }
    if (!transfer.ok)
      return Response.json({ message: t(`earnings.courier_transfer_error_${transfer.reason}`) }, {
        status: transfer.reason === 'conflict' ? 409 : 422, headers,
      })
    return Response.json({ data: { state: transfer.state } }, { status: transfer.state === 'settled' ? 200 : 202, headers })
  }

  const result = await recordPayout(partyType, partyId, body.amountCents, { currency: body.currency, requestId: body.requestId })

  if (!result.ok)
    return response.json({ message: t(`earnings.payout_error_${result.reason}`) }, result.reason === 'conflict' ? 409 : 422)

  return response.json({ data: { paidCents: result.paidCents, currency: result.currency } })
})

/**
 * Reviews, saved places and claims.
 *
 * These carry an `x-visitor` header: a random token the browser mints and
 * keeps, standing in for the account this demo deliberately does not have.
 * It identifies a browser rather than a person and is forgeable, which is
 * fine for what rides on it and is said out loud in `Visitor/identity.ts`.
 */
function visitorOf(request: any): string {
  return String(request?.headers?.get?.('x-visitor') ?? request?.headers?.['x-visitor'] ?? '')
}

/** `GET /api/businesses/{slug}/reviews` */
route.get('/businesses/{slug}/reviews', async (request: any) => {
  const place = await businessBySlug(String(request?.getParam?.('slug') ?? ''))

  if (!place)
    return response.json({ message: 'That business is not listed.' }, 404)

  const businessId = Number(place.business.id)
  const userId = await signedInUserId(request)

  const [list, stats] = await Promise.all([
    reviewsFor(businessId, visitorOf(request), userId),
    statsFor(businessId),
  ])

  // Only the invented partners can be reviewed. The client asks rather than
  // assumes, so the composer is never rendered where it would be refused.
  const canReview = Number(place.business.is_partner) === 1
  // Somebody with a delivered order here rates that order, which is the same
  // review with its proof attached, in place of composing a bare one.
  const ratePath = canReview ? await pendingRatePath(businessId, { visitorToken: visitorOf(request), userId }) : null

  return Response.json({ data: { reviews: list, stats, canReview, ratePath } }, { headers: { 'Cache-Control': 'private, no-store' } })
})

/** `POST /api/businesses/{slug}/reviews` */
route.post('/businesses/{slug}/reviews', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await submitReview({
    businessSlug: String(request?.getParam?.('slug') ?? ''),
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    authorName: String(body?.authorName ?? 'Guest'),
    rating: Number(body?.rating ?? 0),
    title: String(body?.title ?? ''),
    body: String(body?.body ?? ''),
    dishes: String(body?.dishes ?? ''),
    visitedAt: body?.visitedAt ? String(body.visitedAt) : undefined,
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { reviewId: result.reviewId, verified: result.verified } })
})

/** `POST /api/reviews/{id}/helpful` */
route.post('/reviews/{id}/helpful', async (request: any) => {
  const result = await voteOnReview(Number(request?.getParam?.('id') ?? 0), visitorOf(request), true, await signedInUserId(request))

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { voted: result.voted, helpfulCount: result.helpfulCount } })
})

/** `POST /api/reviews/{id}/respond` */
route.post('/reviews/{id}/respond', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await respondToReview(
    Number(request?.getParam?.('id') ?? 0),
    String(body?.businessSlug ?? ''),
    String(body?.text ?? ''),
  )

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { ok: true } })
})

/** `GET /api/saved` and `POST /api/businesses/{slug}/save` */
route.get('/saved', async (request: any) => {
  const data = await favoritesFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/businesses/{slug}/save', async (request: any) => {
  const body = await request.all()
  const saved = typeof body?.saved === 'boolean' ? body.saved : undefined
  const result = await toggleFavorite(String(request?.getParam?.('slug') ?? ''), visitorOf(request), await signedInUserId(request), saved)

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { saved: result.saved } })
})

/**
 * `POST /api/subscribe`
 *
 * The one endpoint here that takes something from a stranger and keeps it, so
 * it is the one that most needs to say as little back as it can: the same
 * answer for a new address and one already on the list, because otherwise it
 * reports whether a given person signed up to anybody who asks.
 */
route.post('/subscribe', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await subscribe(body?.email, body?.source)

  if (!result.ok)
    return response.json({ message: result.error }, 422)

  return response.json({ data: { ok: true } })
})

/** `POST /api/businesses/{slug}/claim`, `GET /api/claims`, `POST /api/claims/{id}/{decision}` */
route.post('/businesses/{slug}/claim', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await submitClaim({
    businessSlug: String(request?.getParam?.('slug') ?? ''),
    claimantName: String(body?.name ?? ''),
    claimantEmail: String(body?.email ?? ''),
    message: String(body?.message ?? ''),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { claimId: result.claimId } })
})

route.get('/claims', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'claims.read'))
    return refuse(viewer)

  const status = request?.query?.status ? String(request.query.status) : undefined

  const data = await claims(status as 'pending' | 'approved' | 'rejected' | undefined)

  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/claims/{id}/{decision}', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'claims.decide'))
    return refuse(viewer)

  const result = await decideClaim(
    Number(request?.getParam?.('id') ?? 0),
    String(request?.getParam?.('decision') ?? '') as 'approved' | 'rejected',
  )

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { ok: true } })
})

/** `GET /api/orders/mine` - the buyer’s history. */
route.get('/orders/mine', async (request: any) => {
  const visitor = visitorOf(request)
  const userId = await signedInUserId(request)
  const [data, surplusReservations] = await Promise.all([
    ordersForBuyer(visitor, userId),
    surplusReservationsForBuyer(visitor, userId),
  ])
  return Response.json({ data, surplusReservations }, { headers: privateOrderHeaders })
})

/**
 * Payment.
 *
 * Sandbox only. `preparePayment` refuses a live Stripe key outright, so these
 * endpoints cannot be pointed at a real account by configuration alone.
 */
route.post('/payment/order-webhook', request => receiveOrderPaymentWebhook(request)).skipCsrf()

route.get('/payment/notice', async () => {
  return response.json({ data: paymentNotice() })
})

const privatePaymentHeaders = { 'Cache-Control': 'private, no-store' }

route.post('/payment/{orderId}/native', async (request) => {
  const payment = await nativeOrderPayment(Number(request.getParam('orderId')), {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })
  if (!payment)
    return Response.json({ message: 'No such payment.' }, { status: 404, headers: privatePaymentHeaders })
  if (payment.state !== 'payment')
    return Response.json({ data: { state: payment.state } }, { headers: privatePaymentHeaders })
  const token = signNativePayment(payment.grant)
  return token
    ? Response.json({ data: { state: 'payment', path: `/payment/native#${token}` } }, { headers: privatePaymentHeaders })
    : Response.json({ message: 'Payment is temporarily unavailable.' }, { status: 503, headers: privatePaymentHeaders })
})

route.post('/payment/native/intent', async (request) => {
  const grant = readNativePayment((await request.all())?.token)
  const setup = grant && (grant.changeId && grant.trackingToken
    ? await payAdjustment(grant.trackingToken, grant, grant.changeId)
    : await preparePayment(grant.orderId, grant))
  return setup
    ? Response.json({ data: setup }, { headers: privatePaymentHeaders })
    : Response.json({ message: 'Open payment from the Tipami app again.' }, { status: 404, headers: privatePaymentHeaders })
})

route.post('/payment/native/confirm', async (request) => {
  const body = await request.all()
  const grant = readNativePayment(body?.token)
  if (!grant)
    return Response.json({ message: 'Open payment from the Tipami app again.' }, { status: 404, headers: privatePaymentHeaders })

  const result = grant.changeId && grant.trackingToken
    ? await confirmAdjustment(grant.trackingToken, grant, grant.changeId)
    : await confirmPayment(typeof body?.transactionId === 'string' ? body.transactionId : '', grant)
  return result.ok
    ? Response.json({ data: { ok: true } }, { headers: privatePaymentHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privatePaymentHeaders })
})

route.post('/payment/{orderId}/intent', async (request: any) => {
  const setup = await preparePayment(Number(request?.getParam?.('orderId') ?? 0), {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })

  return setup
    ? Response.json({ data: setup }, { headers: privatePaymentHeaders })
    : Response.json({ message: 'No such payment.' }, { status: 404, headers: privatePaymentHeaders })
})

route.post('/payment/confirm', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await confirmPayment(typeof body?.transactionId === 'string' ? body.transactionId : '', {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })

  return result.ok
    ? Response.json({ data: { ok: true } }, { headers: privatePaymentHeaders })
    : Response.json({ message: result.reason }, { status: result.status, headers: privatePaymentHeaders })
})

/**
 * CSA shares.
 *
 * A farm's plans are public. Memberships belong to the buyer.
 */
route.get('/csa/{slug}/plans', async (request: any) => {
  const plans = await plansFor(String(request?.getParam?.('slug') ?? ''))
  const testCheckout = shareBillingConfigured()
  return response.json({ data: plans.map(plan => ({ ...plan, testCheckout })) })
})

route.get('/csa/mine', async (request: any) => {
  const data = await membershipsFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/csa/join', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const input = {
    planId: Number(body?.planId ?? 0),
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    name: String(body?.name ?? 'Guest'),
    fulfilment: body?.fulfilment === 'delivery' ? 'delivery' : 'pickup',
    deliveryAddressId: Number(body?.deliveryAddressId) || undefined,
    deliveryAddressToken: typeof body?.deliveryAddressToken === 'string' ? body.deliveryAddressToken : undefined,
    note: String(body?.note ?? ''),
  } as const

  if (shareBillingConfigured()) {
    const result = await beginShareCheckout(input, currentLocale())
    return Response.json(result.checkoutUrl ? { data: { checkoutUrl: result.checkoutUrl } } : { message: result.reason }, {
      status: result.status, headers: privatePaymentHeaders,
    })
  }

  const result = await join(input)
  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { subscriptionId: result.subscriptionId, nextBoxAt: result.nextBoxAt } }, 201)
})

route.get('/csa/checkout/{checkoutId}', async (request: any) => {
  const status = await shareCheckoutStatus(String(request?.getParam?.('checkoutId') ?? ''), visitorOf(request), await signedInUserId(request))
  return Response.json(status ? { data: status } : { message: t('shares.request_failed') }, {
    status: status ? 200 : 404, headers: privatePaymentHeaders,
  })
})

route.post('/csa/billing/webhook', receiveShareBillingWebhook).skipCsrf()

route.post('/csa/mine/{id}/address', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await updateMembershipAddress(Number(request?.getParam?.('id') ?? 0), {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    deliveryAddressId: Number(body?.deliveryAddressId) || undefined,
    deliveryAddressToken: typeof body?.deliveryAddressToken === 'string' ? body.deliveryAddressToken : undefined,
  })
  const headers = { 'Cache-Control': 'private, no-store' }
  return result.ok
    ? Response.json({ data: { ok: true } }, { headers })
    : Response.json({ message: result.reason }, { status: 422, headers })
})

route.post('/csa/{id}/{action}', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const id = Number(request?.getParam?.('id') ?? 0)
  const action = request?.getParam?.('action')
  if (action !== 'pause' && action !== 'resume' && action !== 'cancel')
    return response.json({ message: t('shares.request_failed') }, 422)
  const visitor = visitorOf(request)
  const user = await signedInUserId(request)
  const until = String(body?.until ?? '')
  const result = await changeBilledMembership(id, visitor, user, action, until)
    ?? await setMembershipState(id, visitor, action, until, user)

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { status: result.status, nextBoxAt: result.nextBoxAt } })
})

/**
 * The merchant's own edits.
 *
 * There are no merchant accounts here, so the business is named in the path
 * rather than resolved from a session. That is the demo's honest limitation,
 * not a design: every action already takes the business first, so a real
 * deployment swaps the source of that argument and nothing else.
 */
/**
 * `GET /api/manage/{slug}/shares` - a farm's own view of its season.
 *
 * Behind `shares.manage`, which only a farm holds. Until this existed that
 * permission opened nothing: the shares feature had a customer side and no
 * operator side, so the one kind of business here that sells a subscription
 * could not see the subscriptions.
 */
/**
 * `GET /api/manage/{slug}/codes` - a business's table codes.
 *
 * Behind `business.codes` and the team that owns the business. The printable
 * sheet used to carry these in the page itself, which made every restaurant's
 * codes readable by anyone who guessed the URL - and a table code is what
 * opens a tab at that table.
 *
 * The QR is still an SVG rendered here rather than in the browser: it prints
 * at any size without going soft and gives a phone camera a real vector. Only
 * the delivery changed.
 */
route.get('/manage/{slug}/codes', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'business.codes'))
    return refuse(viewer)

  /*
   * The site's origin, not this API's.
   *
   * A diner scans one of these at the table and has to land on the site.
   * Taking the origin off the incoming request gave them the API's own port,
   * which is a QR code pointing at a JSON endpoint.
   */
  const codes = await tableCodesFor(slug, storefrontOrigin())

  if (!codes)
    return response.json({ message: 'No such business.' }, 404)

  return Response.json({ data: codes }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/manage/{slug}/tables', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const data = await managedTables(slug)
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ code: 'missing', message: t('table_management.missing') }, 404)
})

/**
 * A restaurant's promo codes: `GET` lists them, `POST` writes a new one, and
 * `POST .../{id}` switches one on or off, or lists it at checkout.
 */
route.get('/manage/{slug}/promos', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const data = await managedPromos(slug)
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ message: t('promos.missing_business') }, 404)
})

route.post('/manage/{slug}/promos', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const result = await addManagedPromo(slug, await request.all())
  return result.ok ? response.json({ data: result.data }, 201) : response.json({ message: result.reason }, result.status)
})

route.post('/manage/{slug}/promos/{id}', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const result = await updateManagedPromo(slug, Number(request.getParam('id')), await request.all())
  return result.ok ? response.json({ data: result.data }) : response.json({ message: result.reason }, result.status)
})

const merchantConnectHeaders = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }

route.get('/manage/{slug}/stripe-connect', async (request) => {
  const viewer = await viewerOf(request)
  const merchant = await merchantConnectAccess(viewer, String(request.getParam('slug') ?? ''))
  if (!merchant)
    return refuse(viewer)

  return Response.json({ data: await merchantConnectStatus(merchant) }, { headers: merchantConnectHeaders })
})

route.post('/manage/{slug}/stripe-connect/onboarding', async (request) => {
  const viewer = await viewerOf(request)
  const merchant = await merchantConnectAccess(viewer, String(request.getParam('slug') ?? ''))
  if (!merchant?.canOnboard)
    return refuse(viewer)

  const body = await request.all()
  const result = await startMerchantConnect(merchant, body?.resume === true)
  if (result.data)
    return Response.json(result, { headers: merchantConnectHeaders })
  if (result.reason === 'forbidden')
    return refuse(viewer)

  const status = result.reason === 'missing' ? 404 : result.reason === 'unavailable' ? 502 : 409
  return Response.json({ code: result.reason, message: t(`merchant_connect.${result.reason}`) }, {
    status, headers: merchantConnectHeaders,
  })
}).rateLimit(5, 'minute')

function tableManagementReply(result: { data?: Record<string, unknown>, reason?: string }, success: 200 | 201 = 200) {
  if (!result.reason)
    return response.json(result, success)

  const reason = result.reason
  const status = reason === 'missing' ? 404 : reason === 'invalid' ? 422 : 409
  return response.json({ code: reason, message: t(`table_management.${reason}`) }, status)
}

route.post('/manage/{slug}/tables', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return tableManagementReply(await addManagedTable(slug, await request.all()), 201)
})

route.post('/manage/{slug}/tables/bulk', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return tableManagementReply(await bulkAddManagedTables(slug, await request.all()), 201)
})

route.post('/manage/{slug}/tables/layout', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return tableManagementReply(await saveManagedTableLayout(slug, await request.all()))
})

route.post('/manage/{slug}/tables/{id}', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return tableManagementReply(await changeManagedTable(slug, Number(request.getParam('id')), await request.all()))
})

route.get('/manage/{slug}/review-code', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const business = await db.selectFrom('businesses').where('slug', '=', slug)
    .where('is_partner', '=', 1).where('deleted_at', 'is', null).select('name').executeTakeFirst()
  if (!business)
    return response.json({ message: t('review_code.missing') }, 404)

  const url = new URL(reviewPathFor(slug), storefrontOrigin()).href
  const svg = toSvg(url, { size: 224, margin: 4 })
  return Response.json({ data: { name: business.name, url, svg } }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/manage/{slug}/shares', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'shares.manage'))
    return refuse(viewer)

  const season = await seasonFor(slug)

  if (!season)
    return response.json({ message: 'No such business.' }, 404)

  return Response.json({ data: season }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/manage/{slug}/shares/plans', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'shares.manage'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await createCsaPlan(slug, {
    name: body?.name,
    description: body?.description,
    feeds: body?.feeds,
    priceCents: body?.priceCents,
    cadence: body?.cadence,
    dayOfWeek: body?.dayOfWeek,
    offersDelivery: Boolean(body?.offersDelivery),
    isActive: body?.isActive === undefined ? true : Boolean(body.isActive),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return Response.json({ data: result.season, id: result.id }, { status: 201, headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/manage/{slug}/shares/plans/{id}', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'shares.manage'))
    return refuse(viewer)

  const id = Number(request?.getParam?.('id'))
  if (!Number.isInteger(id) || id < 1)
    return response.json({ message: 'Invalid share plan id.' }, 422)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await updateCsaPlan(slug, id, {
    name: body?.name,
    description: body?.description,
    feeds: body?.feeds,
    priceCents: body?.priceCents === undefined ? undefined : Number(body.priceCents),
    cadence: body?.cadence,
    dayOfWeek: body?.dayOfWeek === undefined ? undefined : Number(body.dayOfWeek),
    offersDelivery: body?.offersDelivery === undefined ? undefined : Boolean(body.offersDelivery),
    isActive: body?.isActive === undefined ? undefined : Boolean(body.isActive),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return Response.json({ data: result.season }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/manage/{slug}/dine-tabs', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return Response.json({ data: await merchantTabs(slug) }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/manage/{slug}/dine-tabs/{id}/close', async (request) => {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return await closeEmptyMerchantTab(slug, Number(request.getParam('id')))
    ? response.json({ data: { closed: true } })
    : response.json({ message: t('merchant_tabs.close_unavailable') }, 409)
})

route.get('/manage/{slug}/dine-payments', async (request) => {
  const viewer = await viewerOf(request)
  const slug = String(request?.getParam?.('slug') ?? '')
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const tab = request.query?.tab
  const tabId = tab === undefined ? undefined : Number(tab)
  if (tabId !== undefined && (!Number.isSafeInteger(tabId) || tabId < 1))
    return response.json({ message: t('dine_refunds.invalid_bill') }, 422)

  return Response.json({ data: await restaurantDinePayments(slug, tabId) }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/manage/{slug}/dine-payments/{id}/refund', async (request) => {
  const viewer = await viewerOf(request)
  const slug = String(request?.getParam?.('slug') ?? '')
  if (!viewer || !await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const id = Number(request?.getParam?.('id'))
  const state = Number.isSafeInteger(id) && id > 0 ? await requestDineRefund(slug, id, viewer.id) : null
  if (!state)
    return response.json({ message: t('dine_refunds.unavailable') }, 404)

  return response.json({ data: { state } }, state === 'pending' ? 202 : 200)
})

route.get('/manage/{slug}', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, String(request?.getParam?.('slug') ?? ''), 'business.manage'))
    return refuse(viewer)

  const view = await manageView(String(request?.getParam?.('slug') ?? ''))

  if (!view)
    return response.json({ message: 'No management view for that business.' }, 404)

  return Response.json({ data: view }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/manage/{slug}/menu-availability', async (request) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const data = await menuAvailabilityEditor(slug)
  return Response.json({ data }, { status: data ? 200 : 404, headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/manage/{slug}/menu-availability', async (request) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const result = await saveMenuAvailability(slug, await request.all() ?? {})
  const headers = { 'Cache-Control': 'private, no-store' }
  if ('reason' in result) {
    const status = { missing: 404, conflict: 409, invalid: 422 }[result.reason]
    return Response.json(result, { status, headers })
  }

  return Response.json({ data: result.target }, { headers })
})

route.get('/manage/{slug}/item-editor', async (request) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const id = request.query?.item === undefined ? undefined : Number(request.query.item)
  if (id !== undefined && (!Number.isSafeInteger(id) || id < 1))
    return response.json({ reason: 'missing' }, 404)

  const data = await menuItemEditor(slug, id)
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ reason: 'missing' }, 404)
})

function menuItemMutation(result: Awaited<ReturnType<typeof saveMenuItem>>, successStatus: 200 | 201 = 200) {
  if ('id' in result)
    return response.json({ data: result }, successStatus)

  const status = result.reason === 'missing' ? 404 : ['archived', 'conflict'].includes(result.reason) ? 409 : 422
  return response.json(result, status)
}

route.post('/manage/{slug}/items', async (request) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const body = await request.all()
  return menuItemMutation(await saveMenuItem(slug, body, { requestId: body?.requestId }), 201)
})

route.post('/manage/{slug}/items/{id}/details', async (request) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const id = Number(request?.getParam?.('id'))
  if (!Number.isSafeInteger(id) || id < 1)
    return response.json({ reason: 'missing' }, 404)

  return menuItemMutation(await saveMenuItem(slug, await request.all(), { id }))
})

route.post('/manage/{slug}/items/{id}/archive', async (request) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const id = Number(request?.getParam?.('id'))
  if (!Number.isSafeInteger(id) || id < 1)
    return response.json({ reason: 'missing' }, 404)

  const body = await request.all()
  return menuItemMutation(await archiveMenuItem(slug, id, body?.archived))
})

route.get('/manage/{slug}/items/{id}/options', async (request) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const data = await readMenuOptions(slug, Number(request?.getParam?.('id')))
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ reason: 'missing' }, 404)
})

route.post('/manage/{slug}/items/{id}/options', async (request) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const body = await request.all()
  const result = await saveMenuOptions(slug, Number(request?.getParam?.('id')), body?.revision, body?.groups)
  if ('reason' in result)
    return response.json({ reason: result.reason }, result.reason === 'missing' ? 404 : result.reason === 'conflict' ? 409 : 422)
  return response.json(result)
})

route.post('/manage/{slug}/items/{id}', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, String(request?.getParam?.('slug') ?? ''), 'business.manage'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await updateItem(
    String(request?.getParam?.('slug') ?? ''),
    Number(request?.getParam?.('id') ?? 0),
    {
      priceCents: body?.priceCents === undefined ? undefined : Number(body.priceCents),
      description: body?.description === undefined ? undefined : String(body.description),
      isAvailable: body?.isAvailable === undefined ? undefined : Boolean(body.isAvailable),
    },
  )

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { ok: true } })
})

route.post('/manage/{slug}/hours', async (request) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const result = await updateHours(slug, await request.all() ?? {})
  const headers = { 'Cache-Control': 'private, no-store' }
  if ('reason' in result) {
    const status = { missing: 404, conflict: 409, invalid: 422, overlap: 422 }[result.reason]
    const reason = result.reason === 'missing' ? 'failed' : result.reason
    return Response.json({ ...result, message: t(`manage.hours_${reason}`) }, { status, headers })
  }

  return Response.json({ data: { ok: true, day: result.day } }, { headers })
})

route.post('/manage/{slug}/fulfilment', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, String(request?.getParam?.('slug') ?? ''), 'business.manage'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await updateFulfilment(String(request?.getParam?.('slug') ?? ''), {
    delivery: body?.delivery === undefined ? undefined : Boolean(body.delivery),
    pickup: body?.pickup === undefined ? undefined : Boolean(body.pickup),
    dineIn: body?.dineIn === undefined ? undefined : Boolean(body.dineIn),
    selfDelivery: typeof body?.selfDelivery === 'boolean' ? body.selfDelivery : undefined,
  })

  if (!result.ok)
    return response.json({ message: result.reason, code: result.code }, 422)

  return response.json({ data: { ok: true } })
})

route.post('/manage/{slug}/profile', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await updateKitchenProfile(slug, {
    prepTimeMinutes: body?.prepTimeMinutes === undefined ? undefined : Number(body.prepTimeMinutes),
    deliveryRadiusMeters: body?.deliveryRadiusMeters === undefined ? undefined : Number(body.deliveryRadiusMeters),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return Response.json({ data: { ok: true, prepTimeMinutes: result.prepTimeMinutes, deliveryRadiusMeters: result.deliveryRadiusMeters } }, { headers: { 'Cache-Control': 'private, no-store' } })
})

/**
 * The operator's own screens.
 *
 * The guard check runs against the database rather than trusting the code that
 * is supposed to enforce it, because a promise nobody can see the state of is
 * one you find out about afterwards.
 */
route.get('/admin/guards', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'guards.read'))
    return refuse(viewer)

  const requestedLocale = new URL(request.url).searchParams.get('locale')
  const locale = dashboardLanguages.find(language => language.code === requestedLocale)?.code ?? currentLocale()
  const report = await runGuards()
  const results = report.results.map(check => ({
    ...check,
    title: translateFor(`guard.${check.key}_name`, locale),
    detail: translateFor(`guard.${check.key}_${check.detailKey}`, locale, check.detailValues),
  }))

  return Response.json({ data: { ...report, results } }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/admin/listings', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)

  const requestedCursor = request?.query?.after
  const after = listingCursor(requestedCursor)
  if (requestedCursor !== undefined && !after)
    return response.json({ message: t('marketplace.invalid_listing_cursor') }, 422)

  const missingKitchenAccess = request?.query?.kitchen === 'missing'
  return Response.json(await listings(String(request?.query?.q ?? ''), after, missingKitchenAccess), { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/admin/listings/{slug}/details', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)

  const data = await listingDetails(String(request.getParam('slug') ?? ''))
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ message: t('listing_editor.missing') }, 404)
})

route.post('/admin/listings/{slug}/details', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)

  const body = await request.all()
  const result = await saveListingDetails(String(request.getParam('slug') ?? ''), body?.revision, body?.details)
  if ('reason' in result)
    return response.json({ message: t(`listing_editor.${result.reason}`) }, result.reason === 'missing' ? 404 : result.reason === 'conflict' ? 409 : 422)
  return response.json(result)
})

route.get('/admin/listings/{slug}/merge', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)

  const result = await mergeCandidates(String(request.getParam('slug') ?? ''), String(request.query?.q ?? ''))
  if ('reason' in result)
    return response.json({ message: t(`listing_merge.${result.reason}`) }, result.reason === 'missing' ? 404 : 422)
  return Response.json({ data: { ...result.data, canConfirm: can(viewer, 'listings.merge') } }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/admin/listings/{slug}/merge', async (request) => {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'listings.merge'))
    return refuse(viewer)

  const body = await request.all()
  const targetSlug = typeof body?.targetSlug === 'string' && body.targetSlug.length <= 180 ? body.targetSlug : ''
  const result = await mergeListing(String(request.getParam('slug') ?? ''), targetSlug, body?.sourceRevision, body?.targetRevision, viewer.id)
  if ('reason' in result && result.reason) {
    const status = result.reason === 'missing' ? 404 : ['conflict', 'claim'].includes(result.reason) ? 409 : 422
    return response.json({ message: t(`listing_merge.${result.reason}`) }, status)
  }
  return response.json(result)
})

route.post('/admin/listings/{slug}/{action}', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)

  const action = String(request?.getParam?.('action') ?? '')

  if (!['hide', 'restore'].includes(action))
    return response.json({ message: 'A listing is hidden or restored.' }, 422)

  const result = await setHidden(String(request?.getParam?.('slug') ?? ''), action === 'hide')

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { ok: true } })
})

route.get('/admin/delivery-issues', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'deliveries.read.issues'))
    return refuse(viewer)

  return Response.json({ data: await openDeliveryIssues() }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/admin/delivery-issues/{stop}/retry', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!viewer || !can(viewer, 'deliveries.retry'))
    return refuse(viewer)

  const stopId = Number(request?.getParam?.('stop'))
  if (!Number.isSafeInteger(stopId) || stopId < 1)
    return response.json({ message: t('marketplace.delivery_retry_unavailable') }, 404)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const priorRetryId = body?.priorRetryId
  if (priorRetryId !== undefined && (typeof priorRetryId !== 'number' || !Number.isSafeInteger(priorRetryId) || priorRetryId < 1))
    return response.json({ message: t('marketplace.delivery_retry_unavailable') }, 422)

  const result = await retryDelivery(stopId, viewer.id, body?.confirmation, priorRetryId)
  if (!result.ok) {
    return result.reason === 'confirmation'
      ? response.json({ message: t('marketplace.delivery_retry_confirmation') }, 422)
      : response.json({ message: t('marketplace.delivery_retry_unavailable') }, 409)
  }

  await publishTrackingChangeForStop(stopId)
  return response.json({ data: { retryId: result.retryId } })
})

route.post('/admin/delivery-issues/{stop}/cancel', async (request: any) => {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'deliveries.cancel'))
    return refuse(viewer)

  const stopId = Number(request?.getParam?.('stop'))
  if (!Number.isSafeInteger(stopId) || stopId < 1)
    return response.json({ message: t('marketplace.delivery_cancel_unavailable') }, 404)

  const cancellation = await cancelFailedDelivery(stopId, viewer.id)
  if (!cancellation)
    return response.json({ message: t('marketplace.delivery_cancel_unavailable') }, 409)

  await publishTrackingChangeForStop(stopId)
  return response.json({ data: { id: cancellation.id, paymentState: cancellation.payment_state } })
})

route.post('/admin/delivery-issues/{stop}/retry-refund', async (request: any) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'deliveries.cancel'))
    return refuse(viewer)

  const stopId = Number(request?.getParam?.('stop'))
  if (!Number.isSafeInteger(stopId) || stopId < 1)
    return response.json({ message: t('marketplace.delivery_cancel_unavailable') }, 404)
  if (!await retryDeliveryCancellationPayment(stopId))
    return response.json({ message: t('marketplace.delivery_cancel_unavailable') }, 409)

  return response.json({ data: { ok: true } })
})

route.get('/admin/farm-box-holds', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'shares.review_holds'))
    return refuse(viewer)

  return Response.json({ data: await marketplacePackingHolds() }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/admin/cancellation-payments', async (request: any) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  return Response.json({ data: await cancellationPayments() }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/admin/cancellation-payments/by-order/{id}', async (request: any) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const id = Number(request?.getParam?.('id'))
  const data = Number.isSafeInteger(id) && id > 0 ? await cancellationPaymentForOrder(id) : null
  return Response.json({ data }, { status: data ? 200 : 404, headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/admin/cancellation-payments/{id}/refund-evidence', async (request: any) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const id = Number(request?.getParam?.('id'))
  const data = Number.isSafeInteger(id) && id > 0 ? await readCancellationRefundEvidence(id) : null
  return Response.json({ data }, { status: data ? 200 : 404, headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/admin/cancellation-payments/{id}/retry', async (request: any) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const cancellationId = Number(request?.getParam?.('id'))
  if (!Number.isSafeInteger(cancellationId) || cancellationId < 1 || !await retryCancellationPayment(cancellationId))
    return response.json({ message: t('marketplace.payment_review_unavailable') }, 409)

  return response.json({ data: { ok: true } })
})

route.get('/admin/connect-transfer-balance', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  return Response.json({ data: await connectTransferBalance() }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/admin/wallet-transfers', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  return Response.json({ data: await pendingWalletTransfers() }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/admin/destination-settlements', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)
  return Response.json({ data: await pendingDestinationSettlements() }, { headers: privatePaymentHeaders })
})

route.post('/admin/destination-settlements/{id}/recheck', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const orderId = Number(request.getParam('id'))
  if (!Number.isSafeInteger(orderId) || orderId < 1)
    return Response.json({ data: null }, { status: 404, headers: privatePaymentHeaders })
  try {
    const state = await recheckDestinationSettlement(orderId)
    return Response.json({ data: state ? { state } : null }, { status: state ? 200 : 404, headers: privatePaymentHeaders })
  }
  catch {
    return Response.json({ data: null }, { status: 503, headers: privatePaymentHeaders })
  }
})

route.post('/admin/wallet-transfers/{id}/recheck', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const orderId = Number(request.getParam('id'))
  if (!Number.isSafeInteger(orderId) || orderId < 1 || !await recheckWalletTransfer(orderId))
    return response.json({ message: t('marketplace.transfer_recheck_unavailable') }, 409)

  return response.json({ data: { ok: true } })
})

route.get('/admin/dine-refunds', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  return Response.json({ data: await marketplaceDineRefunds() }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/admin/dine-refunds/{id}/recheck', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const id = Number(request?.getParam?.('id'))
  if (!Number.isSafeInteger(id) || id < 1 || !await recheckDineRefund(id))
    return response.json({ message: t('dine_refunds.unavailable') }, 409)

  return response.json({ data: { ok: true } }, 202)
})

route.get('/admin/courier-coverage', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'couriers.manage'))
    return refuse(viewer)

  return Response.json({
    data: { ...await courierCoverage(), canInvite: can(viewer, 'couriers.invite') },
  }, { headers: { 'Cache-Control': 'private, no-store' } })
})

const invitationHeaders = { 'Cache-Control': 'private, no-store' }

route.get('/admin/courier-invitations', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'couriers.invite'))
    return refuse(viewer)

  return Response.json({ data: await courierInvitations() }, { headers: invitationHeaders })
})

route.post('/admin/courier-invitations', async (request) => {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'couriers.invite'))
    return refuse(viewer)

  const body = await request.all()
  const result = await createCourierInvitation(body?.email, body?.marketId, viewer.id)
  if (result.reason)
    return Response.json({ message: t(`courier_invitation.${result.reason}`) }, { status: result.reason === 'invalid' ? 422 : 409, headers: invitationHeaders })
  return Response.json(result, { status: 201, headers: invitationHeaders })
})

route.get('/admin/courier-invitations/{id}/link', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'couriers.invite'))
    return refuse(viewer)

  const data = await courierInvitationLink(Number(request.getParam('id')))
  return data
    ? Response.json({ data }, { headers: invitationHeaders })
    : Response.json({ message: t('courier_invitation.unavailable') }, { status: 409, headers: invitationHeaders })
})

route.post('/admin/courier-invitations/{id}/revoke', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'couriers.invite'))
    return refuse(viewer)
  if (!await revokeCourierInvitation(Number(request.getParam('id'))))
    return Response.json({ message: t('courier_invitation.unavailable') }, { status: 409, headers: invitationHeaders })

  return Response.json({ data: { ok: true } }, { headers: invitationHeaders })
})

function invitationReply(result: { data?: unknown, reason?: string }) {
  const { reason } = result
  if (!reason)
    return Response.json(result, { headers: invitationHeaders })

  const status = reason === 'wrong_account' ? 403 : reason === 'expired' ? 410 : reason === 'market_unavailable' ? 409 : reason === 'vehicle_required' ? 422 : 404
  const message = reason === 'vehicle_required' ? t('courier.vehicle_required') : t(`courier_invitation.${reason}`)
  return Response.json({ code: reason, message }, { status, headers: invitationHeaders })
}

route.post('/courier-invitation/preview', async (request) => {
  const viewer = await viewerOf(request)
  if (!viewer)
    return refuse(viewer)

  const body = await request.all()
  return invitationReply(await previewCourierInvitation(body?.challenge, viewer))
})

route.post('/courier-invitation/accept', async (request) => {
  const viewer = await viewerOf(request)
  if (!viewer)
    return refuse(viewer)

  const body = await request.all()
  return invitationReply(await acceptCourierInvitation(body?.challenge, viewer, body?.vehicleType))
})

route.get('/admin/markets', async (request) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'markets.read'))
    return refuse(viewer)

  const markets = await db.selectFrom('markets')
    .select(['id', 'name', 'is_active', 'orders_paused'])
    .orderBy('is_active', 'desc').orderBy('name').execute()

  return Response.json({ data: markets.map(market => ({
    id: market.id, name: market.name,
    active: Number(market.is_active) === 1, ordersPaused: Number(market.orders_paused) === 1,
  })), canManage: can(viewer, 'markets.manage') }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/admin/markets/{id}/orders', async (request: any) => {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'markets.manage'))
    return refuse(viewer)

  const marketId = Number(request?.getParam?.('id') ?? 0)
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  if (!Number.isSafeInteger(marketId) || marketId < 1 || typeof body?.paused !== 'boolean')
    return response.json({ message: t('marketplace.market_orders_invalid') }, 422)

  const market = await db.updateTable('markets')
    .set({ orders_paused: body.paused ? 1 : 0, updated_at: new Date().toISOString() })
    .where('id', '=', marketId).where('is_active', '=', 1).returning('id').executeTakeFirst()

  return market
    ? Response.json({ data: { ordersPaused: body.paused } }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ message: t('marketplace.market_orders_unavailable') }, 409)
})

route.post('/admin/delivery-assignments/{id}/release', async (request: any) => {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'deliveries.retry'))
    return refuse(viewer)

  const routeId = Number(request?.getParam?.('id') ?? 0)
  if (!Number.isSafeInteger(routeId) || routeId < 1)
    return response.json({ message: t('marketplace.release_unavailable') }, 404)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const released = await releaseAssignment(routeId, viewer.id, body?.reason)
  if (!released.ok) {
    return released.reason === 'reason'
      ? response.json({ message: t('marketplace.release_reason_required') }, 422)
      : response.json({ message: t('marketplace.release_unavailable') }, 409)
  }

  await publishTrackingChange(released.orderId)
  return response.json({ data: { ok: true } })
})

route.post('/admin/courier-coverage/{courier}/{market}', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'couriers.manage'))
    return refuse(viewer)

  const courierId = Number(request?.getParam?.('courier'))
  const marketId = Number(request?.getParam?.('market'))
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  if (!Number.isSafeInteger(courierId) || courierId < 1 || !Number.isSafeInteger(marketId) || marketId < 1
    || typeof body?.enabled !== 'boolean')
    return response.json({ message: t('marketplace.coverage_invalid') }, 422)

  if (!await setCourierMarket(courierId, marketId, body.enabled))
    return response.json({ message: t('marketplace.coverage_unavailable') }, 422)

  return response.json({ data: { ok: true } })
})

/**
 * Courier positions.
 *
 * `POST /api/courier/{id}/ping` for a live fix, `/pings` for a batch recorded
 * while the phone had no signal. The newest fix can advance the route
 * through the framework. Earlier fixes retain their original timestamp.
 *
 * The courier ID must match the account sharing its position.
 */
route.post('/courier/{id}/ping', async (request: any) => {
  const id = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await recordPing(id, {
    latitude: Number(body?.latitude),
    longitude: Number(body?.longitude),
    accuracy: body?.accuracy === undefined ? undefined : Number(body.accuracy),
    speed: body?.speed === undefined ? undefined : Number(body.speed),
    heading: body?.heading == null ? undefined : Number(body.heading),
    recordedAt: body?.recordedAt == null ? undefined : Number(body.recordedAt),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { ok: true } })
})

route.post('/courier/{id}/pings', async (request: any) => {
  const id = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const positions = Array.isArray(body?.positions) ? body.positions : []

  if (positions.length === 0)
    return response.json({ message: 'No positions in that batch.' }, 422)

  if (positions.length > courierPingBatchLimit)
    return response.json({ message: `Send up to ${courierPingBatchLimit} positions at a time.` }, 413)

  const result = await recordBatch(id, positions)

  return response.json({ data: result })
})

/** `GET /api/addresses`, `POST /api/addresses`, `POST /api/addresses/{id}/remove` */
route.get('/addresses', async (request: any) => {
  const data = await addressesFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/addresses/confirm', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await confirmDeliveryAddress({
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    businessSlug: String(body?.businessSlug ?? '').slice(0, 120),
    line: String(body?.line ?? ''),
    city: String(body?.city ?? ''),
    postalCode: String(body?.postalCode ?? ''),
  })
  const headers = { 'Cache-Control': 'private, no-store' }
  if (!result.ok)
    return Response.json({ message: result.reason }, { status: result.status, headers })

  return Response.json({ data: { ...result.address, verifiedMarket: result.market, confirmationToken: result.token } }, { headers })
}).middleware('throttle:20,1')

route.post('/addresses', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await saveAddress({
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    label: String(body?.label ?? 'Home'),
    line: String(body?.line ?? ''),
    city: String(body?.city ?? ''),
    postalCode: String(body?.postalCode ?? ''),
    confirmationToken: body?.confirmationToken,
    notes: String(body?.notes ?? ''),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return Response.json({ data: result.address }, { status: 201, headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/addresses/{id}/remove', async (request: any) => {
  const removed = await removeAddress(Number(request?.getParam?.('id') ?? 0), visitorOf(request), await signedInUserId(request))

  if (!removed)
    return response.json({ message: 'Address not found.' }, 404)

  return response.json({ data: { ok: true } })
})

/**
 * Accounts.
 *
 * Optional by design: everything here works from a browser token, and an
 * account exists so the same list appears on a second device. The framework's
 * own `/login` and `/register` handle credentials; these two cover what this
 * app adds on top.
 */
route.get('/account', async (request: any) => {
  const header = String(request?.headers?.get?.('authorization') ?? '')
  const userId = await userIdFromBearer(header)

  return response.json({ data: await accountState(userId, visitorOf(request)) })
})

/**
 * `GET /api/me` - who is signed in, what they run, and what that opens.
 *
 * The operator screens ask this instead of taking a slug out of the URL. See
 * app/Actions/Account/surfaces.ts.
 */
route.get('/me', async (request: any) => {
  const viewer = await viewerOf(request)
  const state = await meState(viewer)

  if (!state)
    return response.json({ message: 'Sign in first.' }, 401)

  return response.json({ data: state })
})

/** `POST /api/account/link` - carry this browser's history onto an account. */
route.post('/account/link', async (request: any) => {
  const header = String(request?.headers?.get?.('authorization') ?? '')
  const userId = await userIdFromBearer(header)

  if (!userId)
    return response.json({ message: 'Sign in first.' }, 401)

  return response.json({ data: await linkVisitorToUser(userId, visitorOf(request)) })
})

/**
 * Resolve a bearer token to a user.
 *
 * Handed to the framework's `findToken`, which hashes the plain text before
 * looking it up. The first version of this queried `oauth_access_tokens` by
 * the token as sent and matched nothing, because what is stored is a hash -
 * failing closed, but for the wrong reason and in a way that would have
 * quietly stayed broken.
 */
async function userIdFromBearer(header: string): Promise<number | null> {
  const plain = header.replace(/^Bearer\s+/i, '').trim()

  if (!plain)
    return null

  const { findToken } = await import('@stacksjs/auth')
  const token = await findToken(plain).catch(() => null)

  if (!token || token.revoked || (token.subjectType && token.subjectType !== 'users'))
    return null

  if (token.expiresAt && new Date(token.expiresAt).getTime() < Date.now())
    return null

  return Number(token.userId)
}

registerPlatformExtensionRoutes({
  visitorOf,
  signedInUserId,
  viewerOf,
  refuse,
  isThisCourier,
})
