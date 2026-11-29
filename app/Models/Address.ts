import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * Somewhere to deliver to.
 *
 * A confirmed address carries the point used to quote and dispatch delivery.
 *
 * The label is what the customer calls it, not what the postal service does.
 * People order to "home", "the office" and "mum's", and asking them to
 * recognise their own address by its street line is asking them to read.
 */
export default defineModel({
  name: 'Address',
  table: 'addresses',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    useUuid: true,
    useTimestamps: true,

    useSearch: {
      displayable: ['id', 'label', 'line', 'city', 'createdAt'],
      searchable: ['label', 'line', 'city'],
      sortable: ['createdAt'],
      filterable: ['customerId'],
    },

    useSeeder: { count: 0 },
  },

  belongsTo: ['Customer'],

  attributes: {
    label: {
      order: 1,
      fillable: true,
      default: 'Home',
      validation: { rule: schema.string().max(40) },
      factory: () => 'Home',
    },

    line: {
      order: 2,
      required: true,
      fillable: true,
      validation: { rule: schema.string().max(255) },
      factory: faker => faker.location.streetAddress(),
    },

    city: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().max(120) },
      factory: () => 'Los Angeles',
    },

    postalCode: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(20) },
      factory: () => '90401',
    },

    /**
     * Coordinates from the market's address registry. Older address rows
     * have no verified market and must be confirmed before use.
     */
    latitude: {
      order: 5,
      fillable: true,
      // `schema.float()`, not `number()`: the latter generates an INTEGER
      // column, and a latitude rounded to a whole degree is sixty miles out.
      validation: { rule: schema.float().min(-90).max(90) },
      factory: () => 34.0195,
    },

    longitude: {
      order: 6,
      fillable: true,
      validation: { rule: schema.float().min(-180).max(180) },
      factory: () => -118.4912,
    },

    /** Which door, which buzzer, which dog. */
    notes: {
      order: 7,
      fillable: true,
      validation: { rule: schema.string().max(300) },
      factory: () => '',
    },

    /**
     * A courier's photograph of where an earlier order was left, kept by the
     * buyer to show the next courier the spot. The uuid of an order photo.
     */
    guidePhoto: {
      order: 12,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(64) },
      factory: () => '',
    },

    isDefault: {
      order: 8,
      fillable: true,
      default: false,
      validation: { rule: schema.boolean() },
      factory: () => false,
    },

    verifiedMarket: {
      order: 9,
      fillable: false,
      validation: { rule: schema.string().max(100) },
      factory: () => '',
    },
  },
} as const)
