import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'SurplusBag',
  table: 'surplus_bags',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useUuid: true, useTimestamps: true },

  attributes: {
    businessId: {
      order: 0,
      required: true,
      fillable: true,
      validation: { rule: schema.number().min(1) },
    },
    title: {
      order: 1,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(120) },
    },
    description: {
      order: 2,
      required: true,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(320) },
    },
    originalPriceCents: {
      order: 3,
      required: true,
      fillable: true,
      validation: { rule: schema.number().min(100) },
    },
    rescuePriceCents: {
      order: 4,
      required: true,
      fillable: true,
      validation: { rule: schema.number().min(50) },
    },
    quantityTotal: {
      order: 5,
      required: true,
      fillable: true,
      default: 1,
      validation: { rule: schema.number().min(1).max(100) },
    },
    quantityRemaining: {
      order: 6,
      required: true,
      fillable: true,
      default: 1,
      validation: { rule: schema.number().min(0).max(100) },
    },
    pickupStart: {
      order: 7,
      required: true,
      fillable: true,
      default: '19:30',
      validation: { rule: schema.string().max(20) },
    },
    pickupEnd: {
      order: 8,
      required: true,
      fillable: true,
      default: '21:00',
      validation: { rule: schema.string().max(20) },
    },
    dietaryTags: {
      order: 9,
      required: true,
      fillable: true,
      default: '[]',
      validation: { rule: schema.string().max(400) },
    },
    isActive: {
      order: 10,
      required: true,
      fillable: true,
      default: true,
      validation: { rule: schema.boolean() },
    },
    isRecurring: {
      order: 11,
      required: true,
      fillable: true,
      default: false,
      validation: { rule: schema.boolean() },
    },
    recurringDays: {
      order: 12,
      required: true,
      fillable: true,
      default: '[]',
      validation: { rule: schema.string().max(100) },
    },
    photoUrl: {
      order: 13,
      required: true,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(500) },
    },
    publishedOn: {
      order: 14,
      nullable: true,
      validation: { rule: schema.string().max(10) },
    },
  },
} as const)
