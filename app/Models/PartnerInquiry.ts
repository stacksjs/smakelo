import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'PartnerInquiry',
  table: 'partner_inquiries',
  primaryKey: 'id',
  autoIncrement: true,

  attributes: {
    businessName: {
      order: 1,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(140) },
    },
    businessType: {
      order: 2,
      required: true,
      fillable: true,
      default: 'restaurant',
      validation: { rule: schema.string().max(40) },
    },
    city: {
      order: 3,
      required: true,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(100) },
    },
    contactName: {
      order: 4,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(120) },
    },
    contactEmail: {
      order: 5,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(200) },
    },
    monthlyOrders: {
      order: 6,
      required: true,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
    },
    referralCode: {
      order: 7,
      required: true,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(48) },
    },
    notes: {
      order: 8,
      required: true,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(1200) },
    },
    status: {
      order: 9,
      required: true,
      fillable: true,
      default: 'new',
      validation: { rule: schema.enum(['new', 'contacted', 'approved', 'declined']) },
    },
    createdAt: {
      order: 10,
      fillable: false,
      validation: { rule: schema.string().max(64) },
    },
  },
} as const)
