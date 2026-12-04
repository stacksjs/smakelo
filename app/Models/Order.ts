import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * An order, scoped to the business it was placed with.
 *
 * Overrides the framework's Order, which belongs to a Customer and a Coupon.
 * That is right for one shop and wrong for a marketplace: without a business,
 * nothing says whose kitchen is cooking it, whose menu priced it, or who gets
 * paid.
 *
 * The additions are the business, the money that is not the merchant's
 * (`serviceFeeCents` beside the existing delivery fee and tip), the subtotal
 * the fees were computed from, a scheduled time distinct from the predicted
 * one, and the table or tab for an order placed in the room.
 */
export default defineModel({
  name: 'Order',
  table: 'orders',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'businessId', 'customerId', 'status', 'totalAmount', 'orderType', 'createdAt'],
      searchable: ['id', 'customerId', 'status', 'orderType'],
      sortable: ['createdAt', 'updatedAt', 'totalAmount', 'estimatedDeliveryTime'],
      filterable: ['status', 'orderType', 'customerId', 'businessId'],
    },

    useSeeder: {
      count: 20,
    },

    observe: true,
  },

  hasMany: ['OrderItem', 'Payment', 'LicenseKey', 'DeliveryStop'],
  belongsTo: [
    'Business',
    'Customer',
    'Coupon',
    'Table',
    'Tab',
    'GroupOrder',
    { model: 'Market', onDelete: 'restrict' },
  ],

  attributes: {
    status: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required(),
      },
      /*
       * The canonical vocabulary is `OrderStatus` in
       * `commerce/src/orders/events.ts`, which is what `canTransition` and
       * `emitForStatus` are keyed on. The factory used to generate
       * PREPARING / READY / CANCELED, none of which are in that union, so
       * seeded orders could not legally transition anywhere.
       *
       * The column stays a free string rather than an enum: existing
       * databases hold the old spellings, and adding a CHECK constraint here
       * would fail their next migration rather than fix their data.
       */
      factory: faker => faker.helpers.arrayElement(['PENDING', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED']),
    },

    totalAmount: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0),
      },
      factory: faker => faker.number.int({ min: 100, max: 2000 }),
    },

    currency: {
      order: 4,
      fillable: true,
      default: 'USD',
      validation: {
        rule: schema.string().required().max(3),
      },
      factory: faker => faker.helpers.arrayElement(['USD', 'EUR', 'GBP', 'CAD', 'AUD']),
    },

    taxAmount: {
      default: 0,
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().min(0),
      },
      factory: faker => faker.number.int({ min: 10, max: 200 }),
    },

    discountAmount: {
      default: 0,
      order: 6,
      fillable: true,
      validation: {
        rule: schema.number().min(0),
      },
      factory: faker => faker.number.int({ min: 0, max: 150 }),
    },

    deliveryFee: {
      default: 0,
      order: 7,
      fillable: true,
      validation: {
        rule: schema.number().min(0),
      },
      factory: faker => faker.number.int({ min: 0, max: 100 }),
    },

    tipAmount: {
      default: 0,
      order: 8,
      fillable: true,
      validation: {
        rule: schema.number().min(0),
      },
      factory: faker => faker.number.int({ min: 0, max: 200 }),
    },

    orderType: {
      order: 9,
      fillable: true,
      validation: {
        rule: schema.string().required(),
      },
      factory: faker => faker.helpers.arrayElement(['DINE_IN', 'TAKEOUT', 'DELIVERY']),
    },

    /** The team responsible for delivery when the order was placed. */
    merchantDelivery: {
      nullable: true,
      validation: { rule: schema.boolean() },
    },

    /** Whether a pickup or delivery was placed with card checkout enabled. */
    requiresCheckoutPayment: {
      nullable: true,
      validation: { rule: schema.boolean() },
    },

    /** Wallet tender confirmed by the buyer at placement, in minor units. */
    checkoutWalletCents: {
      required: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
    },

    /** Deadline for starting the cash portion of a wallet checkout, in epoch milliseconds. */
    checkoutWalletExpiresAt: {
      nullable: true,
      validation: { rule: schema.number().min(0) },
    },

    deliveryAddress: {
      order: 10,
      fillable: true,
      validation: {
        rule: schema.string(),
      },
      factory: faker => faker.location.streetAddress(),
    },

    specialInstructions: {
      order: 11,
      fillable: true,
      validation: {
        rule: schema.string(),
      },
      factory: faker => faker.helpers.maybe(() => faker.lorem.sentence(), { probability: 0.3 }),
    },

    estimatedDeliveryTime: {
      order: 12,
      fillable: true,
      validation: {
        rule: schema.string(),
      },
      factory: (faker) => {
        const now = new Date()
        const futureDate = new Date(now.getTime() + faker.number.int({ min: 15, max: 120 }) * 60000)
        return futureDate.toISOString()
      },
    },

    /**
     * Unguessable handle for the customer-facing tracking page.
     *
     * A tracking URL is opened from an SMS, on a phone, by someone who is not
     * signed in, so it authorises on possession of this token. Sequential
     * order ids would let anyone walk the table.
     */
    trackingToken: {
      order: 13,
      unique: true,
      fillable: true,
      validation: { rule: schema.string().max(64) },
      factory: faker => faker.string.alphanumeric({ length: 32 }),
    },

    /** Geocoded delivery destination, so the map has somewhere to point. */
    deliveryLatitude: {
      order: 14,
      fillable: true,
      validation: { rule: schema.number().min(-90).max(90) },
      factory: faker => faker.location.latitude(),
    },

    deliveryLongitude: {
      order: 15,
      fillable: true,
      validation: { rule: schema.number().min(-180).max(180) },
      factory: faker => faker.location.longitude(),
    },

    appliedCouponId: {
      order: 16,
      fillable: true,
      validation: {
        rule: schema.string(),
      },
      factory: faker => faker.helpers.maybe(() => faker.string.uuid(), { probability: 0.2 }),
    },

    /**
     * The platform's cut, in cents.
     *
     * Kept beside the delivery fee and the tip rather than folded into the
     * total, because these three go to three different parties: the platform
     * keeps this, the courier gets the delivery fee and all of the tip, and the
     * merchant gets what is left. A single total cannot be split back out
     * afterwards, and the ledger has to agree with what the customer was shown.
     */
    serviceFeeCents: {
      order: 20,
      required: true,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
      factory: () => 0,
    },

    /** Sum of the line items before any fee, tax or tip. Cents. */
    subtotalCents: {
      order: 21,
      required: true,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
      factory: () => 0,
    },

    /**
     * When the customer asked for it, or null for as soon as possible.
     *
     * Distinct from `estimatedDeliveryTime`, which is what the system predicts.
     * One is a promise the customer made to themselves; the other is a guess
     * the system keeps revising.
     */
    scheduledFor: {
      order: 22,
      fillable: true,
      validation: { rule: schema.timestamp() },
      factory: () => null,
    },

    /**
     * How the courier hands it over: 'door' leaves it at the door, 'hand'
     * waits for the buyer. Only read for a delivery.
     */
    dropoffOption: {
      order: 23,
      fillable: true,
      default: 'door',
      validation: { rule: schema.enum(['door', 'hand']) },
      factory: () => 'door',
    },

    /**
     * What the courier needs to find the door: the gate code, the back house,
     * the buzzer that does not work.
     *
     * Kept apart from `specialInstructions`, which is for the kitchen. One box
     * for both sent "no onions" to the courier and "ring twice" to the cook.
     */
    deliveryInstructions: {
      order: 24,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(500) },
      factory: () => '',
    },

    /** The number a courier may call about this order. Not an account field: a buyer can give a different one per order. */
    contactPhone: {
      order: 25,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(32) },
      factory: () => '',
    },

    /** 'standard', or 'priority' for a courier who carries this order alone and straight there. */
    deliverySpeed: {
      order: 26,
      fillable: true,
      default: 'standard',
      validation: { rule: schema.enum(['standard', 'priority']) },
      factory: () => 'standard',
    },

    /**
     * The part of `deliveryFee` that paid for priority, in cents.
     *
     * A breakdown, not a second fee: it is already inside the delivery fee,
     * which is what the courier is owed, so the ledger needs no new kind of row
     * to stay whole.
     */
    priorityFeeCents: {
      order: 27,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
      factory: () => 0,
    },

    /**
     * A tip for the kitchen, in cents. The business keeps all of it.
     *
     * Apart from `tipAmount`, which is the courier's: two tips to two people,
     * and a single figure could not be paid out to either.
     */
    storeTipCents: {
      order: 29,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
      factory: () => 0,
    },

    /** When it reached the buyer's hands or door. Null until then. */
    deliveredAt: {
      order: 30,
      fillable: true,
      validation: { rule: schema.timestamp() },
      factory: () => null,
    },

    /**
     * Where exactly the courier should leave it, when the buyer moved the pin.
     *
     * Guidance for the last few metres only. The fee, the range check and the
     * route were worked out from the verified address in `deliveryLatitude`
     * and `deliveryLongitude`, and a pin cannot move those.
     */
    dropoffPinLatitude: {
      order: 31,
      fillable: true,
      validation: { rule: schema.number() },
      factory: () => null,
    },

    dropoffPinLongitude: {
      order: 32,
      fillable: true,
      validation: { rule: schema.number() },
      factory: () => null,
    },

    /**
     * The other pins a buyer may place for the courier: where the entrance
     * is, and where to park. JSON, `{ entrance?: [lat, lng], parking?: [lat, lng] }`.
     * Like the drop-off pin, they guide and decide nothing.
     */
    deliveryPins: {
      order: 35,
      fillable: true,
      default: '{}',
      validation: { rule: schema.string().max(200) },
      factory: () => '{}',
    },

    /** How the buyer said they would pay, chosen before the order was placed. */
    paymentPreference: {
      order: 33,
      fillable: true,
      default: 'card',
      validation: { rule: schema.enum(['card', 'wallet']) },
      factory: () => 'card',
    },

    /** When the buyer rated the order. Null until they do, and they do it once. */
    ratedAt: {
      order: 34,
      fillable: true,
      validation: { rule: schema.timestamp() },
      factory: () => null,
    },

    /** A line for whoever receives it when the order is a gift. Empty otherwise. */
    giftMessage: {
      order: 28,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(300) },
      factory: () => '',
    },

    /** Who a gift is for, so the courier asks for them at the door. Empty when it is not a gift. */
    giftRecipient: {
      order: 36,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(80) },
      factory: () => '',
    },
  },

  dashboard: {
    enabled: false,
    label: 'Orders',
    columns: ['id', 'business', 'status', 'orderType', 'totalAmount', 'createdAt'],
    filters: ['status', 'orderType', 'business'],
    fields: {
      orderType: { label: 'Fulfilment' },
      totalAmount: { label: 'Total', format: 'money', currencyField: 'currency' },
      createdAt: { label: 'Placed at' },
    },
    writes: [],
  },
} as const)
