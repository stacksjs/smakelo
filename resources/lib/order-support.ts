import type { OrderIssueRecord } from '../../app/Actions/Order/issues'

type RefundIssue = Pick<OrderIssueRecord, 'status' | 'approvedCents' | 'refundConfirmed' | 'walletRestoredCents'>

export function supportCardRefundUnderReview(issue: RefundIssue): number {
  const { approvedCents, walletRestoredCents } = issue
  if (issue.status !== 'refund_settlement_review' || !Number.isSafeInteger(approvedCents)
    || !Number.isSafeInteger(walletRestoredCents) || walletRestoredCents < 0)
    return 0
  return Math.max(0, approvedCents - walletRestoredCents)
}

export function supportRefreshDelay(issues: RefundIssue[]): number | undefined {
  if (issues.some(issue => issue.status === 'refund_pending' || issue.status === 'refund_processing'))
    return 15_000
  if (issues.some(issue => issue.status === 'refund_settlement_review'
    || (issue.refundConfirmed && issue.approvedCents > issue.walletRestoredCents)))
    return 60_000
}
