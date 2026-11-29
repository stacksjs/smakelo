import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'CourierInvitation',
  table: 'courier_invitations',
  primaryKey: 'id',
  autoIncrement: true,
  belongsTo: [
    { model: 'Market', onDelete: 'restrict' },
    { model: 'User', foreignKey: 'invited_by_user_id', onDelete: 'set null' },
    { model: 'User', foreignKey: 'accepted_by_user_id', onDelete: 'set null' },
  ],
  indexes: [
    { name: 'courier_invitations_recipient_index', columns: ['email', 'market_id', 'status'] },
  ],
  traits: {
    useUuid: true,
    useTimestamps: true,
    gdpr: { subject: { email: 'email' }, erasure: 'delete', basis: 'contract', purpose: 'Courier onboarding' },
  },
  attributes: {
    marketId: { required: true, validation: { rule: schema.number().required().min(1) } },
    email: {
      personal: true,
      required: true,
      validation: { rule: schema.string().email().required().max(320) },
    },
    status: {
      required: true,
      default: 'pending',
      validation: { rule: schema.enum(['pending', 'accepted', 'revoked']) },
    },
    expiresAt: { required: true, validation: { rule: schema.timestamp().required() } },
  },
  dashboard: { enabled: false },
} as const)
