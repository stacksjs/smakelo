import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * A question somebody asked about a place, for the people who have been.
 *
 * "Do I need to book?", "Is it loud?", "Can I bring the dog?" - the things a
 * menu and opening hours do not answer, asked of the community rather than of
 * the business. Asking takes an account, so a question has somebody to be
 * answered to (app/Actions/Social/community.ts).
 */
export default defineModel({
  name: 'PlaceQuestion',
  table: 'place_questions',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },

  belongsTo: [
    { model: 'Business', onDelete: 'cascade' },
    { model: 'User', onDelete: 'cascade' },
  ],

  indexes: [
    { name: 'place_questions_business_index', columns: ['business_id'] },
  ],

  attributes: {
    body: {
      order: 1,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().min(8).max(300) },
    },
    /** Hidden rather than deleted when moderated, like a review. */
    isPublished: {
      order: 2,
      required: true,
      fillable: true,
      default: true,
      validation: { rule: schema.boolean() },
    },
  },
} as const)
