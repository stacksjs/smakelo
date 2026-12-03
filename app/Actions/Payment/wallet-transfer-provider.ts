import type { Stripe } from '@stacksjs/payments'
import { stripeCardBalance } from './connect-transfer-balance'
import { destinationIsReady } from './merchant-connect'
import { sandboxKeys } from './sandbox'

type Currency = 'usd' | 'eur'
export type TransferFunding = { currency: Currency, cents: number, fxQuote: string | null, fxExpiresAt: number | null }
export type WalletTransfer = Pick<Stripe.Transfer, 'id' | 'livemode' | 'amount' | 'amount_reversed' | 'currency' | 'destination' | 'destination_payment' | 'metadata' | 'reversed' | 'source_transaction' | 'source_type' | 'transfer_group'>
export type WalletRecipientPayment = Pick<Stripe.Charge, 'id' | 'livemode' | 'amount' | 'currency' | 'paid' | 'source_transfer'> & {
  balance_transaction: (Pick<Stripe.BalanceTransaction, 'currency' | 'net' | 'source'> & { exchange_rate?: number | null }) | string | null
}

export interface WalletTransferProvider {
  destinationReady: typeof destinationIsReady
  funding: (account: string, currency: Currency, amount: number) => Promise<TransferFunding | null>
  available: (currency: Currency) => Promise<number>
  list: (group: string) => Promise<{ data: WalletTransfer[], has_more: boolean }>
  create: (account: string, group: string, order: string, funding: TransferFunding) => Promise<WalletTransfer>
  recipientPayment: (account: string, payment: string) => Promise<WalletRecipientPayment>
}

export interface CourierTransferProvider extends Pick<WalletTransferProvider, 'funding' | 'available' | 'list' | 'recipientPayment'> {
  createCourier: WalletTransferProvider['create']
}

export function walletTransferObjectId(value: string | { id: string } | null | undefined) {
  return typeof value === 'string' ? value : value?.id
}

export async function readConnectRecipient(
  transfer: WalletTransfer,
  destination: { account: string, currency: Currency, cents: number },
  funding: TransferFunding,
  provider: Pick<WalletTransferProvider, 'recipientPayment'>,
) {
  const recipientId = walletTransferObjectId(transfer.destination_payment)
  if (!recipientId)
    return { state: 'awaiting_confirmation' } as const
  const recipient = await provider.recipientPayment(destination.account, recipientId)
  if (recipient.id !== recipientId || recipient.livemode !== false || !recipient.paid || walletTransferObjectId(recipient.source_transfer) !== transfer.id
    || recipient.amount !== funding.cents || recipient.currency !== funding.currency)
    return { state: 'review' } as const
  const balance = recipient.balance_transaction
  if (!balance || typeof balance === 'string')
    return { state: 'awaiting_confirmation' } as const
  if (walletTransferObjectId(balance.source) !== recipientId || balance.currency !== destination.currency || balance.net !== destination.cents)
    return { state: 'review' } as const
  return { state: 'matched', rate: balance.currency === funding.currency ? 1 : balance.exchange_rate } as const
}

export type WalletReversal = Pick<Stripe.TransferReversal, 'id' | 'amount' | 'currency' | 'destination_payment_refund' | 'metadata' | 'source_refund' | 'transfer'> & {
  balance_transaction: Pick<Stripe.BalanceTransaction, 'amount' | 'currency' | 'net' | 'source'> | string | null
}
export type WalletRecipientRefund = Pick<Stripe.Refund, 'id' | 'amount' | 'currency' | 'charge' | 'status'> & {
  balance_transaction: Pick<Stripe.BalanceTransaction, 'currency' | 'net' | 'source'> | string | null
}
export interface WalletReversalProvider extends Pick<WalletTransferProvider, 'list' | 'recipientPayment'> {
  reversals: (id: string) => Promise<{ data: WalletReversal[], has_more: boolean }>
  reverse: (transfer: string, amount: number, reference: string, reason?: 'support') => Promise<void>
  recipientRefund: (account: string, refund: string) => Promise<WalletRecipientRefund>
}

const fxVersion = '2026-09-30.preview'

interface TransferFxQuote {
  id: string
  livemode: boolean
  lock_expires_at: number
  lock_status: string
  to_currency: string
  rates?: { usd?: { rate_details?: { base_rate?: number } } }
  usage?: { type: string, transfer?: { destination: string } }
}

export async function stripeWalletTransfers(): Promise<WalletTransferProvider & WalletReversalProvider & CourierTransferProvider | null> {
  const keys = sandboxKeys()
  if ('reason' in keys)
    return null
  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  const opts = { apiKey: keys.secret, timeout: 4500, maxNetworkRetries: 0 }

  async function balances() {
    const balance = await stripe.balance.retrieve({}, opts)
    if (balance.livemode !== false)
      throw new Error('Expected Stripe sandbox transfer funds.')
    return balance.available
  }

  async function createTransfer(account: string, group: string, reference: string, funding: TransferFunding, purpose: 'wallet' | 'courier'): Promise<WalletTransfer> {
    const metadata: Stripe.MetadataParam = purpose === 'wallet' ? { tipamiConnectOrder: reference } : { tipamiCourierTransfer: reference }
    const params = { destination: account, transfer_group: group, amount: funding.cents,
      currency: funding.currency, source_type: 'card' as const, metadata }
    const options = { ...opts, idempotencyKey: stacksIdempotencyKey(`tipami.${purpose}-transfer`, reference) }
    return funding.fxQuote
      ? stripe.rawRequest('POST', '/v1/transfers', { ...params, fx_quote: funding.fxQuote }, { ...options, apiVersion: fxVersion })
      : stripe.transfers.create(params, options)
  }

  return {
    destinationReady: destinationIsReady,
    async funding(account, currency, cents) {
      const available = await balances()
      if (stripeCardBalance(available, currency) >= cents)
        return { currency, cents, fxQuote: null, fxExpiresAt: null }
      if (currency !== 'eur' || stripeCardBalance(available, 'usd') < 1)
        return null

      const quote: TransferFxQuote = await stripe.rawRequest('POST', '/v1/fx_quotes', {
        to_currency: 'eur', from_currencies: ['usd'], lock_duration: 'five_minutes',
        usage: { type: 'transfer', transfer: { destination: account } },
      }, { ...opts, apiVersion: fxVersion })
      const rate = quote.rates?.usd?.rate_details?.base_rate
      if (quote.livemode !== false || !/^fxq_[a-z0-9]+$/i.test(quote.id) || quote.to_currency !== 'eur'
        || quote.usage?.type !== 'transfer' || quote.usage.transfer?.destination !== account
        || quote.lock_status !== 'active' || !Number.isSafeInteger(quote.lock_expires_at)
        || quote.lock_expires_at <= Date.now() / 1000 || typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0)
        throw new Error('Stripe returned an invalid transfer quote.')
      // The connected balance uses the base rate. Check that the rounded
      // source amount can represent the exact net merchant amount in EUR.
      const sourceCents = Math.round(cents / rate)
      if (!Number.isSafeInteger(sourceCents) || sourceCents < 1 || Math.round(sourceCents * rate) !== cents)
        throw new Error('Stripe cannot quote the exact merchant proceeds.')
      return stripeCardBalance(available, 'usd') >= sourceCents
        ? { currency: 'usd', cents: sourceCents, fxQuote: quote.id, fxExpiresAt: quote.lock_expires_at }
        : null
    },
    available: async currency => stripeCardBalance(await balances(), currency),
    list: group => stripe.transfers.list({ transfer_group: group, limit: 2 }, opts),
    create: (account, group, order, funding) => createTransfer(account, group, order, funding, 'wallet'),
    createCourier: (account, group, request, funding) => createTransfer(account, group, request, funding, 'courier'),
    recipientPayment: (account, payment) => stripe.charges.retrieve(payment, { expand: ['balance_transaction'] }, { ...opts, stripeAccount: account }),
    reversals: id => stripe.transfers.listReversals(id, { limit: 100, expand: ['data.balance_transaction'] }, opts),
    async reverse(transfer, amount, reference, reason) {
      const metadata = { [reason === 'support' ? 'tipamiOrderIssue' : 'tipamiCancellationId']: reference }
      const operation = reason === 'support' ? 'tipami.wallet-support-reversal' : 'tipami.wallet-transfer-reversal'
      await stripe.transfers.createReversal(transfer, { amount, metadata }, {
        ...opts, idempotencyKey: stacksIdempotencyKey(operation, transfer, reference),
      })
    },
    recipientRefund: (account, refund) => stripe.refunds.retrieve(refund, { expand: ['balance_transaction'] }, { ...opts, stripeAccount: account }),
  }
}
