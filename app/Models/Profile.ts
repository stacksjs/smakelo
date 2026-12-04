import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * A person's public face on Tipami: the page their reviews, photographs and
 * lists are gathered on, and the two things about it that are theirs to decide.
 *
 * One row per account, made the first time somebody would link to it
 * (app/Actions/Social/profile.ts). Everything a profile shows is something the
 * person already said in public; this row adds what they say about themselves
 * and who may see the rest.
 */
export default defineModel({
  name: 'Profile',
  table: 'profiles',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },

  belongsTo: [{ model: 'User', onDelete: 'cascade' }],

  indexes: [
    { name: 'profiles_user_id_unique', columns: ['user_id'], unique: true },
    { name: 'profiles_handle_unique', columns: ['handle'], unique: true },
  ],

  attributes: {
    /** What the address is made of (/people/{handle}); never the account's id or email. */
    handle: {
      order: 1,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(64) },
    },
    /** A line about themselves, in their words. */
    bio: {
      order: 2,
      required: true,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(280) },
    },
    city: {
      order: 3,
      required: true,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(80) },
    },
    /**
     * Off closes the page to everyone but its owner. Their reviews stay on the
     * places they were written about, under the same name; what goes is the
     * way from one to all the others.
     */
    isPublic: {
      order: 4,
      required: true,
      fillable: true,
      default: true,
      validation: { rule: schema.boolean() },
    },
    /** Saved places are a note to yourself until the owner says otherwise. */
    showsSaved: {
      order: 5,
      required: true,
      fillable: true,
      default: false,
      validation: { rule: schema.boolean() },
    },
    /** JSON-encoded array of preferred dietary tags (e.g. vegan, gluten_free). */
    dietaryTags: {
      order: 6,
      required: true,
      fillable: true,
      default: '[]',
      validation: { rule: schema.string().max(400) },
    },
    /** JSON-encoded array of allergen exclusions (e.g. nuts, dairy, gluten). */
    allergenExclusions: {
      order: 7,
      required: true,
      fillable: true,
      default: '[]',
      validation: { rule: schema.string().max(400) },
    },
    /** JSON-encoded array of favorite cuisines/flavors for tailored recommendations. */
    favoriteCuisines: {
      order: 8,
      required: true,
      fillable: true,
      default: '[]',
      validation: { rule: schema.string().max(400) },
    },
  },
} as const)
