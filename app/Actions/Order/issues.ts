import { evaluateBuyerIssueRisk, faultPartyForIssue } from '@stacksjs/commerce/issues'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { customerIdsForBuyer } from '../Visitor/identity'
import { notifyBuyerOrderMilestone } from '../Notify/dispatch'
import { allocateOrderIssue, parseAffectedItems } from './issue-allocation'
import { enqueueIssueRefund, supportRefundSettlementReview } from './issue-refund'

export type OrderIssueCategory
  = | 'missing_item'
    | 'wrong_item'
    | 'damaged_in_transit'
    | 'cold_or_late'
    | 'never_delivered'

export type IssueFaultParty = 'merchant' | 'courier' | 'platform'

export interface ReportIssueInput {
  category: OrderIssueCategory
  affectedItems?: Array<{ orderItemId: number, quantity?: number }>
  description?: string
  photoUuid?: string | null
  preferCredit?: boolean
}

export interface OrderIssueRecord {
  id: number
  uuid: string
  orderId: number
  category: OrderIssueCategory
  description: string
  photoUuid: string | null
  requestedCents: number
  approvedCents: number
  taxRefundCents: number
  feeRefundCents: number
  faultParty: IssueFaultParty
  resolutionType: 'refund' | 'credit' | 'pending_review' | 'rejected'
  status: string
  refundConfirmed: boolean
  walletRestoredCents: number
  riskScore: number
  createdAt: string | null
}

interface ReportableItem {
  id: number
  name: string
  quantity: number
}

const REPORTABLE_ORDER_STATUSES = ['DELIVERED', 'OUT_FOR_DELIVERY', 'SHIPPED']

const ALLOWED_CATEGORIES: readonly OrderIssueCategory[] = [
  'missing_item',
  'wrong_item',
  'damaged_in_transit',
  'cold_or_late',
  'never_delivered',
]

export function faultPartyFor(category: OrderIssueCategory): IssueFaultParty {
  return faultPartyForIssue(category)
}

function evaluateRisk(input: {
  completedOrders: number
  recentIssues30d: number
  lifetimeIssues: number
  requestedCents: number
}): { decision: 'auto_approve' | 'credit_only' | 'manual_review', score: number } {
  const assessment = evaluateBuyerIssueRisk({
    completedOrderCount: input.completedOrders,
    recentIssueCount30d: input.recentIssues30d,
    lifetimeIssueCount: input.lifetimeIssues,
    requestedRefundCents: input.requestedCents,
    hasPhotoEvidence: false,
  })
  return { decision: assessment.decision, score: assessment.riskScore }
}

function shapeIssue(row: Record<string, unknown>): OrderIssueRecord {
  const walletRestoredCents = Number(row.wallet_restored_cents ?? 0)
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    orderId: Number(row.order_id),
    category: String(row.category) as OrderIssueCategory,
    description: String(row.description ?? ''),
    photoUuid: row.photo_uuid ? String(row.photo_uuid) : null,
    requestedCents: Number(row.requested_cents ?? 0),
    approvedCents: Number(row.approved_cents ?? 0),
    taxRefundCents: Number(row.tax_refund_cents ?? 0),
    feeRefundCents: Number(row.fee_refund_cents ?? 0),
    faultParty: String(row.fault_party ?? 'platform') as IssueFaultParty,
    resolutionType: String(row.resolution_type ?? 'pending_review') as OrderIssueRecord['resolutionType'],
    status: String(row.status ?? 'open'),
    refundConfirmed: row.status === 'refunded' && (Boolean(row.stripe_refund_id) || walletRestoredCents > 0),
    walletRestoredCents,
    riskScore: Number(row.risk_score ?? 0),
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

type IssueReportError = { ok: false, status: 403 | 404 | 409 | 422, reason: string }

export async function reportOrderIssue(
  trackingToken: string,
  buyer: { visitorToken: unknown, userId: number | null },
  input: ReportIssueInput,
): Promise<{ ok: true, issue: OrderIssueRecord } | IssueReportError> {
  if (!ALLOWED_CATEGORIES.includes(input.category))
    return { ok: false, status: 422, reason: 'Please choose a valid issue category.' }

  const saved = await db.transaction(() => writeOrderIssue(trackingToken, buyer, input), sqliteWriteOptions())
  if (!saved.ok)
    return saved

  const { issue, customerId, businessId } = saved
  const business = await db.selectFrom('businesses').where('id', '=', businessId).select('name').executeTakeFirst()
  await notifyBuyerOrderMilestone({
    orderId: issue.orderId,
    customerId,
    trackingToken,
    businessName: String(business?.name ?? 'Tipami'),
    stage: `issue_${issue.status}`,
    headline: issue.resolutionType === 'credit' ? 'Your Tipami credit is ready' : 'We received your order issue',
    detail: issue.resolutionType === 'credit'
      ? 'Instant Tipami credit has been added to your wallet.'
      : issue.resolutionType === 'refund'
        ? 'We recorded your refund request.'
        : 'Our support team has received your claim and will follow up shortly.',
  })
  return { ok: true, issue }
}

async function writeOrderIssue(
  trackingToken: string,
  buyer: { visitorToken: unknown, userId: number | null },
  input: ReportIssueInput,
): Promise<{ ok: true, issue: OrderIssueRecord, customerId: number, businessId: number } | IssueReportError> {
  const order = await db.selectFrom('orders')
    .where('tracking_token', '=', trackingToken)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!order.customer_id || !customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: 'Only the buyer who placed this order can report an issue.' }

  if (!REPORTABLE_ORDER_STATUSES.includes(String(order.status)))
    return { ok: false, status: 409, reason: 'Issues can only be reported once an order is prepared or delivered.' }

  const orderId = Number(order.id)
  const customerId = Number(order.customer_id)
  const items = await db.selectFrom('order_items')
    .where('order_id', '=', orderId)
    .orderBy('id')
    .select(['id', 'price', 'quantity'])
    .execute() as Parameters<typeof allocateOrderIssue>[1]
  const priorIssues = await db.selectFrom('order_issues')
    .where('order_id', '=', orderId)
    .where('status', '!=', 'rejected')
    .select(['category', 'affected_items_json', 'approved_cents', 'requested_cents', 'tax_refund_cents', 'fee_refund_cents'])
    .execute() as Parameters<typeof allocateOrderIssue>[2]

  const allocation = allocateOrderIssue({
    subtotalCents: Number(order.subtotal_cents ?? 0),
    discountCents: Number(order.discount_amount ?? 0),
    taxCents: Number(order.tax_amount ?? 0),
    deliveryFeeCents: Number(order.delivery_fee ?? 0),
    serviceFeeCents: Number(order.service_fee_cents ?? 0),
    tipCents: Number(order.tip_amount ?? 0),
    storeTipCents: Number(order.store_tip_cents ?? 0),
    totalCents: Number(order.total_amount ?? 0),
  }, items, priorIssues, input)
  if (!allocation.ok)
    return allocation

  const { requestedCents, taxRefundCents, feeRefundCents, affectedItems } = allocation

  // Buyer claim history for automated trust/abuse scoring
  const [historyRow] = await db.unsafe(`
    SELECT
      (SELECT COUNT(*) FROM orders WHERE customer_id IN (${customerIds.map(() => '?').join(',')}) AND status = 'DELIVERED') AS completed_orders,
      (SELECT COUNT(*) FROM order_issues WHERE customer_id IN (${customerIds.map(() => '?').join(',')}) AND created_at >= datetime('now', '-30 days')) AS recent_30d,
      (SELECT COUNT(*) FROM order_issues WHERE customer_id IN (${customerIds.map(() => '?').join(',')})) AS lifetime_issues
  `, [...customerIds, ...customerIds, ...customerIds]).execute() as Array<{ completed_orders: number, recent_30d: number, lifetime_issues: number }>

  const risk = evaluateRisk({
    completedOrders: Number(historyRow?.completed_orders ?? 0),
    recentIssues30d: Number(historyRow?.recent_30d ?? 0),
    lifetimeIssues: Number(historyRow?.lifetime_issues ?? 0),
    requestedCents,
  })

  const faultParty = faultPartyFor(input.category)
  const resolutionType: OrderIssueRecord['resolutionType'] = risk.decision === 'manual_review'
    ? 'pending_review'
    : (risk.decision === 'credit_only' || input.preferCredit)
        ? 'credit'
        : 'refund'
  const status = resolutionType === 'pending_review'
    ? 'needs_review'
    : resolutionType === 'credit'
      ? 'credit_issued'
      : 'refund_pending'
  const approvedCents = resolutionType === 'pending_review' ? 0 : requestedCents
  const currency = String(order.currency ?? 'usd')
  const uuid = crypto.randomUUID()

  const issue = await db.insertInto('order_issues').values({
    uuid,
    order_id: orderId,
    customer_id: customerId,
    category: input.category,
    affected_items_json: JSON.stringify(affectedItems),
    description: String(input.description ?? '').trim().slice(0, 1000),
    photo_uuid: input.photoUuid ? String(input.photoUuid).trim().slice(0, 64) : null,
    requested_cents: requestedCents,
    approved_cents: approvedCents,
    tax_refund_cents: taxRefundCents,
    fee_refund_cents: feeRefundCents,
    fault_party: faultParty,
    resolution_type: resolutionType,
    risk_score: risk.score,
    status,
    resolved_at: resolutionType === 'credit' ? new Date().toISOString() : null,
  } as never).returning('id').executeTakeFirstOrThrow()

  if (resolutionType === 'credit' && approvedCents > 0) {
    await db.insertInto('store_credits').values({
      uuid: crypto.randomUUID(),
      customer_id: customerId,
      business_id: null,
      amount_cents: approvedCents,
      currency,
      reason: `Order #${orderId} issue credit (${input.category})`,
      order_id: orderId,
    } as never).executeTakeFirst()
  }

  if (resolutionType === 'refund')
    await enqueueIssueRefund(Number(issue.id))

  const created = await db.selectFrom('order_issues').where('uuid', '=', uuid).selectAll().executeTakeFirstOrThrow()
  return { ok: true, issue: shapeIssue(created), customerId, businessId: Number(order.business_id) }
}

export async function listOrderIssues(
  trackingToken: string,
  buyer: { visitorToken: unknown, userId: number | null },
): Promise<{ ok: true, issues: OrderIssueRecord[], canReport: boolean, reportableItems: ReportableItem[], reorderOrderId: number | null } | { ok: false, status: 403 | 404, reason: string }> {
  const order = await db.selectFrom('orders').where('tracking_token', '=', trackingToken).select(['id', 'customer_id', 'status']).executeTakeFirst()
  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!order.customer_id || !customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: 'Not authorized to view issues for this order.' }

  const rows = await db.unsafe(`
    SELECT issue.*, COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
      WHERE restoration.order_issue_id = issue.id), 0) AS wallet_restored_cents
    FROM order_issues AS issue WHERE issue.order_id = ? ORDER BY issue.id DESC
  `, [order.id]).execute() as Array<Record<string, unknown>>

  const canReport = REPORTABLE_ORDER_STATUSES.includes(String(order.status))
  const lines = canReport
    ? await db.selectFrom('order_items')
        .leftJoin('products', 'products.id', '=', 'order_items.product_id')
        .where('order_items.order_id', '=', Number(order.id))
        .orderBy('order_items.id')
        .select(['order_items.id', 'order_items.quantity', 'order_items.product_name', 'products.name as catalog_name'])
        .execute()
    : []
  const reportableItems = lines.map(line => ({
    id: Number(line.id),
    name: String(line.product_name ?? line.catalog_name ?? ''),
    quantity: Number(line.quantity),
  }))
  return {
    ok: true,
    issues: rows.map(shapeIssue),
    canReport,
    reportableItems,
    reorderOrderId: order.status === 'DELIVERED' ? Number(order.id) : null,
  }
}

export async function openAdminOrderIssues(includeResolved = false, orderId?: number) {
  const rows = await db.unsafe(`
    WITH support_issues AS (
      SELECT issues.*, orders.currency, orders.status AS order_status, businesses.name AS business_name,
        COALESCE(issues.resolved_at, strftime('%Y-%m-%dT%H:%M:%fZ', issues.created_at)) AS history_at,
        EXISTS (SELECT 1 FROM order_connect_payments WHERE order_connect_payments.order_id = issues.order_id) AS connected_payment,
        (SELECT MIN(review.id) FROM order_issues AS review
          WHERE review.order_id = issues.order_id AND review.status = 'refund_settlement_review') AS settlement_review_id,
        COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
          WHERE restoration.order_issue_id = issues.id), 0) AS wallet_restored_cents,
        EXISTS (
          SELECT 1 FROM ledger_entries
          WHERE ledger_entries.order_id = issues.order_id
            AND ledger_entries.kind = 'refund'
            AND ledger_entries.external_reference = 'order-issue:' || issues.uuid
        ) AS ledger_only
      FROM order_issues AS issues
      JOIN orders ON orders.id = issues.order_id
      LEFT JOIN businesses ON businesses.id = orders.business_id
      ${orderId === undefined ? '' : 'WHERE issues.order_id = ?'}
    ), recent_resolutions AS (
      SELECT id FROM support_issues
      WHERE ? = 1 AND (
        (resolved_at IS NOT NULL AND (
          status IN ('credit_issued', 'rejected')
          OR (status = 'refunded' AND (stripe_refund_id IS NOT NULL OR wallet_restored_cents > 0))
        ))
        ${orderId === undefined ? '' : "OR status = 'refund_superseded'"}
      )
      ORDER BY history_at DESC, id DESC ${orderId === undefined ? 'LIMIT 20' : ''}
    )
    SELECT *, id IN (SELECT id FROM recent_resolutions) AS recent_resolution FROM support_issues
    WHERE status IN ('needs_review', 'refund_pending', 'refund_processing', 'refund_review', 'refund_uncertain', 'refund_failed', 'refund_settlement_review')
      OR (
        status IN ('auto_approved', 'refunded') AND resolution_type = 'refund'
        AND stripe_refund_id IS NULL AND wallet_restored_cents = 0 AND ledger_only = 1
      )
      OR id IN (SELECT id FROM recent_resolutions)
    ORDER BY recent_resolution ASC,
      CASE status WHEN 'refund_settlement_review' THEN 0 WHEN 'needs_review' THEN 1 ELSE 2 END,
      CASE WHEN recent_resolution THEN history_at END DESC,
      CASE WHEN recent_resolution THEN id END DESC, id ASC
  `, [...(orderId === undefined ? [] : [orderId]), includeResolved ? 1 : 0]).execute() as Array<Record<string, unknown>>
  if (!rows.length)
    return []

  const itemOrderIds = [...new Set(rows.map(row => Number(row.order_id)))]
  const lines = await db.selectFrom('order_items').where('order_id', 'in', itemOrderIds)
    .select(['id', 'order_id', 'product_name']).execute()
  const names = new Map(lines.map(line => [Number(line.id), line]))
  return rows.map(row => ({
    ...shapeIssue(row),
    currency: String(row.currency).toLowerCase(),
    businessName: row.business_name ? String(row.business_name) : null,
    orderClosed: ['CANCELLED', 'REFUNDED'].includes(String(row.order_status)),
    connectedPayment: Boolean(row.connected_payment),
    recentResolution: Boolean(row.recent_resolution),
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    settlementReviewRefundId: row.status === 'refund_settlement_review' && row.stripe_refund_id ? String(row.stripe_refund_id) : null,
    failedCardRefundCents: row.status === 'refund_settlement_review' && row.stripe_refund_id
      ? Number(row.approved_cents) - Number(row.wallet_restored_cents) : null,
    refundSettlementReviewId: row.settlement_review_id == null ? null : Number(row.settlement_review_id),
    historicalRefund: row.stripe_refund_id == null && Number(row.wallet_restored_cents) === 0 && row.resolution_type === 'refund'
      && ['auto_approved', 'refunded'].includes(String(row.status)) && Boolean(row.ledger_only),
    affectedItems: (parseAffectedItems(String(row.affected_items_json)) ?? []).map(({ orderItemId, quantity }) => {
      const line = names.get(orderItemId)
      return {
        orderItemId,
        quantity,
        name: line && Number(line.order_id) === Number(row.order_id) ? line.product_name : null,
      }
    }),
  }))
}

export async function decideAdminOrderIssue(
  issueId: number,
  decision: unknown,
): Promise<{ ok: true, issue: OrderIssueRecord } | { ok: false, reason: string, status?: 409 }> {
  if (decision !== 'approve_refund' && decision !== 'approve_credit' && decision !== 'reject')
    return { ok: false, reason: 'Choose a valid decision for the report.' }
  return await db.transaction(async () => {
    const row = await db.selectFrom('order_issues').where('id', '=', issueId).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
    if (!row)
      return { ok: false as const, reason: 'Issue not found.' }
    if (row.status !== 'needs_review')
      return { ok: false as const, reason: 'This issue has already been decided.' }

    const order = await db.selectFrom('orders').where('id', '=', Number(row.order_id)).select(['currency', 'status']).executeTakeFirst()
    if (!order || (decision !== 'reject' && ['CANCELLED', 'REFUNDED'].includes(String(order.status))))
      return { ok: false as const, reason: 'The order is closed for this decision.' }
    if (decision === 'approve_refund' && await supportRefundSettlementReview(Number(row.order_id)))
      return { ok: false, status: 409, reason: 'Resolve the earlier card refund before approving another refund.' }

    const amount = decision === 'reject' ? 0 : Number(row.requested_cents ?? 0)
    const nextStatus = decision === 'reject' ? 'rejected' : decision === 'approve_credit' ? 'credit_issued' : 'refund_pending'
    const nextRes = decision === 'reject' ? 'rejected' : decision === 'approve_credit' ? 'credit' : 'refund'

    await db.updateTable('order_issues').set({
      approved_cents: amount,
      resolution_type: nextRes,
      status: nextStatus,
      resolved_at: decision === 'approve_refund' ? null : new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as never).where('id', '=', issueId).execute()

    if (decision === 'approve_credit' && amount > 0) {
      await db.insertInto('store_credits').values({
        uuid: crypto.randomUUID(),
        customer_id: Number(row.customer_id),
        business_id: null,
        amount_cents: amount,
        currency: String(order?.currency ?? 'usd'),
        reason: `Order #${row.order_id} approved issue credit`,
        order_id: Number(row.order_id),
      } as never).executeTakeFirst()
    }
    else if (decision === 'approve_refund')
      await enqueueIssueRefund(issueId)

    const updated = await db.selectFrom('order_issues').where('id', '=', issueId).selectAll().executeTakeFirst() as Record<string, unknown>
    return { ok: true as const, issue: shapeIssue(updated) }
  }, sqliteWriteOptions())
}
