import type { DineBill, DineSplit } from '../../app/Actions/Dine/bill'
import type { dinePaymentStatus } from '../../app/Actions/Dine/billing'
import type { TableSession } from '../../app/Actions/Dine/tables'
import { apiGet, send } from './session'

interface Signal<T> {
  (): T
  set: (value: T) => void
}

type Session = TableSession & { bill: DineBill | null, testCheckout: boolean }
type Receipt = Awaited<ReturnType<typeof dinePaymentStatus>>

interface TableSignals {
  session: Signal<Session | null>
  bill: Signal<DineBill | null>
  receipt: Signal<Receipt>
  receiptReference: Signal<string>
  splitMode: Signal<DineSplit['mode']>
  diners: Signal<number>
  assignments: Signal<Record<number, number>>
  loading: Signal<boolean>
  token: Signal<string>
  billError: Signal<string>
  busy: Signal<boolean>
}

export function tableSessionHandlers(signals: TableSignals) {
  const { session, bill, receipt, receiptReference, splitMode, diners, assignments, loading, token, billError, busy } = signals

  function say(key: string, fallback = ''): string {
    const language = (globalThis as typeof globalThis & { Tipami?: { t?: (key: string, fallback: string) => string } }).Tipami
    return language?.t?.(key, fallback) ?? fallback
  }

  function menuLink(): string {
    const current = session()
    return current ? `/places/${current.business.slug}?table=${encodeURIComponent(token())}&tab=${current.tab.id}` : '/discover'
  }

  const currency = () => bill()?.currency ?? receipt()?.bill.currency ?? session()?.business.currency ?? 'usd'
  const numberedRounds = () => session()?.rounds.map((round, index) => ({ ...round, number: index + 1 })) ?? []
  const orderedItems = () => numberedRounds().flatMap(round => round.items)
  const seatOptions = () => Array.from({ length: diners() }, (_, index) => index + 1)
  const due = () => bill() ? bill()!.totalCents - bill()!.paidCents : 0
  const served = () => Boolean(session()?.rounds.length && session()!.rounds.every(round => round.status === 'DELIVERED'))
  const itemsForShare = (share: DineBill['shares'][number]) => orderedItems().filter(item => share.itemIds.includes(item.id))

  function assignItem(itemId: number, diner: number): void {
    assignments.set({ ...assignments(), [itemId]: diner })
  }

  function changeDiners(count: number): void {
    diners.set(Math.max(2, Math.min(40, count || 2)))
  }

  function reportError(reason: unknown): void {
    billError.set(say(`table.error_${reason}`, say('table.bill_error', 'That bill could not be loaded. Try again.')))
  }

  async function refreshReceipt(): Promise<void> {
    if (!receiptReference() || busy())
      return
    busy.set(true)
    billError.set('')
    try {
      const reference = receiptReference()
      for (let attempt = 0; attempt < 8 && receiptReference() === reference; attempt++) {
        const response = await apiGet(`/api/dine-checkout/${encodeURIComponent(reference)}`)
        if (!response.ok) {
          reportError('share_unavailable')
          return
        }
        const { data } = await response.json()
        receipt.set(data)
        if (data.status !== 'pending')
          break
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
    }
    catch {
      reportError('provider_unavailable')
    }
    finally {
      busy.set(false)
    }
  }

  async function load(): Promise<void> {
    const { pathname, search } = location
    const parameters = new URLSearchParams(search)
    const reference = parameters.get('checkout') ?? parameters.get('checkoutAttempt') ?? ''
    const code = pathname.match(/^(?:\/[a-z]{2})?\/t\/([a-z0-9]+)\/?$/i)?.[1] ?? parameters.get('code') ?? ''
    token.set(code)
    receiptReference.set(reference)

    try {
      if (reference)
        await refreshReceipt()
      else if (code) {
        const response = await fetch(`/api/table-sessions/${encodeURIComponent(code)}`)
        if (response.ok) {
          const { data } = await response.json()
          session.set(data)
          bill.set(data.bill)
          if (loading())
            changeDiners(data.table.seats)
        }
        else {
          session.set(null)
        }
      }
    }
    catch {
      reportError('provider_unavailable')
    }
    finally {
      loading.set(false)
    }
  }

  async function prepareBill(): Promise<void> {
    const current = session()
    if (!current || busy())
      return

    billError.set('')
    const mode = splitMode()
    let split: DineSplit = { mode: 'single_payer' }
    if (mode === 'even')
      split = { mode, diners: diners() }
    if (mode === 'by_item') {
      const picks = orderedItems().map(item => ({ itemId: item.id, diner: assignments()[item.id] ?? 0 }))
      if (picks.some(pick => pick.diner < 1 || pick.diner > diners())) {
        reportError('unassigned_items')
        return
      }
      split = { mode, diners: diners(), assignments: picks }
    }

    busy.set(true)
    try {
      const response = await send(`/api/tabs/${current.tab.id}/bill`, { tableCode: token(), split })
      const { data, reason } = await response.json()
      if (response.ok)
        bill.set(data)
      else
        reportError(reason)
    }
    catch {
      reportError('provider_unavailable')
    }
    finally {
      busy.set(false)
    }
  }

  async function refreshBill(): Promise<void> {
    const current = bill()
    if (!current)
      return
    try {
      const response = await send(`/api/tabs/${current.tabId}/bill/status`, { tableCode: token(), reference: current.reference })
      const { data, reason } = await response.json()
      if (response.ok)
        bill.set(data)
      else
        reportError(reason)
    }
    catch {
      reportError('provider_unavailable')
    }
  }

  async function pay(number: number): Promise<void> {
    const current = bill()
    if (!current || busy())
      return
    busy.set(true)
    billError.set('')
    try {
      const response = await send(`/api/tabs/${current.tabId}/shares/${number}/checkout`, { tableCode: token() })
      const { data, reason } = await response.json()
      if (!response.ok) {
        if (reason === 'share_paid' || reason === 'payment_pending')
          await refreshBill()
        reportError(reason)
        return
      }
      const checkout = new URL(data.checkoutUrl)
      if (checkout.origin !== 'https://checkout.stripe.com')
        throw new Error('Invalid Stripe checkout URL')
      location.assign(checkout.href)
    }
    catch {
      reportError('provider_unavailable')
    }
    finally {
      busy.set(false)
    }
  }

  return { load, prepareBill, refreshBill, pay, refreshReceipt, menuLink, say, currency, numberedRounds, orderedItems, seatOptions, due, served, itemsForShare, assignItem, changeDiners }
}
