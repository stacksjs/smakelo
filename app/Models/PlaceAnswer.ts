import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * An answer to a question about a place.
 *
 * Anybody with an account may answer, and so may the business. An answer from
 * someone who runs the place is marked as such when it is written, so it keeps
 * saying so even after they stop running it (app/Actions/Social/community.ts).
 */
export default defineModel({
  name: 'PlaceAnswer',
  table: 'place_answers',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },

  belongsTo: [
    { model: 'PlaceQuestion', onDelete: 'cascade' },
    { model: 'User', onDelete: 'cascade' },
  ],

  indexes: [
    { name: 'place_answers_question_index', columns: ['place_question_id'] },
  ],

  attributes: {
    body: {
      order: 1,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().min(2).max(1000) },
    },
    /** Written by somebody who runs the place. */
    fromBusiness: {
      order: 2,
      required: true,
      fillable: true,
      default: false,
      validation: { rule: schema.boolean() },
    },
    isPublished: {
      order: 3,
      required: true,
      fillable: true,
      default: true,
      validation: { rule: schema.boolean() },
    },
  },
} as const)
