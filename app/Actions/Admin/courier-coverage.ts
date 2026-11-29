import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { offerReadyDeliveries, withdrawCourierOffer } from '../Delivery/dispatch'
import { dispatchableOrders } from '../Delivery/issues'
import { unstartedAssignments } from '../Delivery/release'

export async function courierCoverage() {
  const markets = await db.unsafe(`
    WITH dispatchable AS (${dispatchableOrders})
    SELECT markets.id, markets.name, markets.is_active AS active,
      (SELECT COUNT(*) FROM dispatchable WHERE dispatchable.market_id = markets.id
        AND NOT EXISTS (SELECT 1 FROM delivery_offers WHERE order_id = dispatchable.order_id AND status = 'pending')) AS waiting
    FROM markets ORDER BY markets.is_active DESC, markets.name
  `).execute() as Array<{ id: number, name: string, active: number, waiting: number }>

  const roster = await db.unsafe(`
    SELECT couriers.id, couriers.name,
      CASE WHEN couriers.status = 'active' AND EXISTS (
          SELECT 1 FROM delivery_offers
          WHERE delivery_offers.courier_id = couriers.id AND delivery_offers.status = 'pending'
        ) THEN 'offered'
        WHEN couriers.status = 'active' THEN 'available'
        ELSE couriers.status END AS capacity,
      (SELECT MIN(strftime('%Y-%m-%dT%H:%M:%fZ', delivery_routes.created_at)) FROM delivery_routes
        WHERE delivery_routes.courier_id = couriers.id AND delivery_routes.status = 'planned'
          AND delivery_routes.started_at IS NULL) AS assignedAt
    FROM couriers WHERE couriers.user_id IS NOT NULL ORDER BY couriers.name
  `).execute() as Array<{
    id: number
    name: string
    capacity: 'available' | 'offered' | 'on_delivery' | 'on_break' | 'offline'
    assignedAt: string | null
  }>
  const memberships = await db.selectFrom('courier_markets')
    .select(['courier_id', 'market_id'])
    .execute() as Array<{ courier_id: number, market_id: number }>

  const couriers = roster.map(courier => ({
    ...courier,
    marketIds: memberships.filter(row => row.courier_id === courier.id).map(row => row.market_id),
  }))

  return { couriers, assignments: await unstartedAssignments(), markets: markets.map((market) => {
    const serving = couriers.filter(courier => courier.marketIds.includes(market.id))
    const available = serving.filter(courier => courier.capacity === 'available').length
    const offered = serving.filter(courier => courier.capacity === 'offered').length
    const assigned = serving.filter(courier => courier.capacity === 'on_delivery').length
    return { ...market, available, offered, assigned, onShift: available + offered + assigned }
  }) }
}

export async function setCourierMarket(courierId: number, marketId: number, enabled: boolean): Promise<boolean> {
  return await db.transaction(async () => {
    const courier = await db.selectFrom('couriers')
      .where('id', '=', courierId)
      .where('user_id', 'is not', null)
      .select('id')
      .executeTakeFirst()
    const market = await db.selectFrom('markets').where('id', '=', marketId)
      .select(['id', 'is_active'])
      .executeTakeFirst()

    if (!courier || !market || (enabled && Number(market.is_active) !== 1))
      return false

    if (enabled) {
      const existing = await db.selectFrom('courier_markets')
        .where('courier_id', '=', courierId).where('market_id', '=', marketId)
        .select('id').executeTakeFirst()

      if (!existing) {
        await db.insertInto('courier_markets').values({ courier_id: courierId, market_id: marketId }).execute()
        await offerReadyDeliveries()
      }
    }
    else {
      await db.deleteFrom('courier_markets').where('courier_id', '=', courierId).where('market_id', '=', marketId).execute()
      const releasedOrderId = await withdrawCourierOffer(courierId, marketId)

      if (releasedOrderId !== undefined)
        await offerReadyDeliveries(releasedOrderId)
    }

    return true
  }, sqliteWriteOptions())
}
