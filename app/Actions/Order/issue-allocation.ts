import type { OrderIssueCategory, ReportIssueInput } from './issues'

interface IssueOrderAmounts {
  subtotalCents: number
  discountCents: number
  taxCents: number
  deliveryFeeCents: number
  serviceFeeCents: number
  tipCents: number
  storeTipCents: number
  totalCents: number
}

interface OrderLine {
  id: number
  price: number
  quantity: number
}

interface AffectedLine {
  orderItemId: number
  quantity: number
  cents: number
}

interface PriorIssue {
  category: OrderIssueCategory
  affected_items_json: string
  approved_cents: number
  requested_cents: number
  tax_refund_cents: number
  fee_refund_cents: number
}

function proportionalDelta(before: number, amount: number, total: number, share: number): number {
  if (total <= 0 || amount <= 0)
    return 0
  return Math.round((before + amount) * share / total) - Math.round(before * share / total)
}

export function parseAffectedItems(json: string): AffectedLine[] | null {
  try {
    const lines = JSON.parse(json)
    if (Array.isArray(lines) && lines.every(line => line && Number.isSafeInteger(line.orderItemId)
      && Number.isSafeInteger(line.quantity) && line.quantity > 0))
      return lines
  }
  catch {}
  return null
}

export function allocateOrderIssue(
  order: IssueOrderAmounts,
  items: OrderLine[],
  prior: PriorIssue[],
  input: Pick<ReportIssueInput, 'category' | 'affectedItems'>,
): {
  ok: true
  requestedCents: number
  taxRefundCents: number
  feeRefundCents: number
  affectedItems: AffectedLine[]
} | { ok: false, status: 409 | 422, reason: string } {
  const { subtotalCents, taxCents, deliveryFeeCents, serviceFeeCents, totalCents } = order
  const paidFoodCents = subtotalCents - order.discountCents
  const taxableCents = paidFoodCents + deliveryFeeCents + serviceFeeCents
  // The recorded total discriminates inclusive and exclusive tax, even if a
  // restaurant moved to another market after the order was placed.
  const addedTaxCents = totalCents - taxableCents - order.tipCents - order.storeTipCents
  if (Object.values(order).some(value => !Number.isSafeInteger(value) || value < 0)
    || paidFoodCents < 0 || (addedTaxCents !== 0 && addedTaxCents !== taxCents)
    || (addedTaxCents === 0 && taxCents > taxableCents))
    return { ok: false, status: 409, reason: 'The original order amounts could not be verified.' }

  const reservedQuantities = new Map<number, number>()
  let priorAmount = 0
  let priorTax = 0
  let priorFees = 0
  let priorGoodwill = false
  for (const issue of prior) {
    const lines = parseAffectedItems(issue.affected_items_json)
    if (!lines)
      return { ok: false, status: 409, reason: 'Earlier reports for this order could not be verified.' }
    for (const line of lines)
      reservedQuantities.set(line.orderItemId, (reservedQuantities.get(line.orderItemId) ?? 0) + line.quantity)
    priorAmount += Number(issue.approved_cents || issue.requested_cents)
    priorTax += Number(issue.tax_refund_cents)
    priorFees += Number(issue.fee_refund_cents)
    priorGoodwill ||= issue.category === 'cold_or_late' && lines.length === 0
  }

  const priorTaxable = Math.max(0, priorAmount - (addedTaxCents > 0 ? priorTax : 0))
  const remainingFood = Math.max(0, paidFoodCents - Math.max(0, priorTaxable - priorFees))
  const affectedItems: AffectedLine[] = []
  let itemRefundCents = 0
  if (input.category === 'never_delivered') {
    itemRefundCents = remainingFood
  }
  else if (input.category === 'cold_or_late' && !input.affectedItems?.length) {
    if (priorGoodwill)
      return { ok: false, status: 409, reason: 'A cold or late order report already covers this order.' }
    itemRefundCents = Math.min(1500, Math.round(paidFoodCents * 0.25))
  }
  else {
    // Divide the order-level discount over the original sorted line amounts.
    // Rounding at consecutive boundaries conserves cents across reports.
    const itemsById = new Map<number, OrderLine & { offset: number }>()
    let offset = 0
    for (const item of items) {
      itemsById.set(Number(item.id), { ...item, offset })
      offset += Number(item.price) * Number(item.quantity)
    }
    for (const selection of input.affectedItems ?? []) {
      const line = itemsById.get(selection?.orderItemId)
      if (!line)
        return { ok: false, status: 422, reason: 'Select affected items from your order.' }
      const orderedQuantity = Number(line.quantity)
      const quantity = selection.quantity === undefined ? orderedQuantity : selection.quantity
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > orderedQuantity)
        return { ok: false, status: 422, reason: 'Choose a quantity between one and the number ordered.' }
      const reserved = reservedQuantities.get(Number(line.id)) ?? 0
      if (quantity > orderedQuantity - reserved)
        return { ok: false, status: 409, reason: 'An earlier report already covers some of the selected items.' }

      itemsById.delete(Number(line.id))
      const price = Number(line.price)
      const cents = proportionalDelta(line.offset + reserved * price, quantity * price, subtotalCents, paidFoodCents)
      itemRefundCents += cents
      affectedItems.push({ orderItemId: Number(line.id), quantity, cents })
    }
    if (!affectedItems.length)
      return { ok: false, status: 422, reason: 'Select at least one affected item from your order.' }
  }

  const feeEntitlement = input.category === 'never_delivered'
    ? deliveryFeeCents + serviceFeeCents
    : input.category === 'damaged_in_transit' ? deliveryFeeCents : 0
  const feeRefundCents = Math.max(0, feeEntitlement - priorFees)
  const payableFood = Math.min(itemRefundCents, remainingFood)
  if (payableFood < itemRefundCents && affectedItems.length) {
    // Record the payable portion on each line if an earlier whole-order credit
    // has consumed part of the order-wide food balance.
    let before = 0
    for (const line of affectedItems.sort((a, b) => a.orderItemId - b.orderItemId)) {
      const quoted = line.cents
      line.cents = proportionalDelta(before, quoted, itemRefundCents, payableFood)
      before += quoted
    }
  }
  const requestedTaxable = payableFood + feeRefundCents
  const taxRefundCents = Math.min(
    Math.max(0, taxCents - priorTax),
    proportionalDelta(priorTaxable, requestedTaxable, taxableCents, taxCents),
  )
  const requestedCents = requestedTaxable + (addedTaxCents > 0 ? taxRefundCents : 0)
  if (requestedCents <= 0 || requestedCents > totalCents - priorAmount)
    return { ok: false, status: 409, reason: 'There is no remaining amount to compensate for this report.' }

  return { ok: true, requestedCents, taxRefundCents, feeRefundCents, affectedItems }
}
