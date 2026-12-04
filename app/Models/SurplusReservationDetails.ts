import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

export default defineModel({
  name: 'SurplusReservationDetails',
  table: 'surplus_reservation_details',
  primaryKey: 'id',
  autoIncrement: true,
  dashboard: { enabled: false },

  attributes: {
    reservationId: {
      required: true,
      unique: true,
      validation: { rule: schema.number().required() },
    },
    currency: {
      required: true,
      validation: { rule: schema.string().required().max(3) },
    },
    pickupStart: {
      required: true,
      validation: { rule: schema.string().required().max(20) },
    },
    pickupEnd: {
      required: true,
      validation: { rule: schema.string().required().max(20) },
    },
  },
} as const)
