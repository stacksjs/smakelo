import { Job } from '@stacksjs/queue'
import { reconcileOrderIssueRefund } from '../Actions/Order/issue-refund'

export default new Job({
  name: 'ReconcileOrderIssueRefund',
  description: 'Reconcile a card refund approved through order support',
  queue: 'delivery-refunds',
  async handle(payload: { issueId: number, requestedAt: number, attempt: number, readOnly: boolean }) {
    await reconcileOrderIssueRefund(payload.issueId, payload.requestedAt, payload.attempt, payload.readOnly)
  },
})
