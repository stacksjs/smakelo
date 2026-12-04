import FrameworkCoupon from '@stacksjs/defaults/app/Models/commerce/Coupon.ts'
import { extendModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * A promo code, which here belongs to the business that gives it.
 *
 * The framework's coupon is a shop's own: one seller, so nobody has to ask
 * whose discount it is. On a marketplace that is the whole question. A code
 * is the restaurant's offer, it works on that restaurant's menu only, and what
 * it takes off comes out of that restaurant's revenue (see `priceOrder`). A
 * code with no business is not honoured at checkout: a discount nobody agreed
 * to fund is money the ledger cannot place.
 *
 * `discountValue` is a percentage for `percentage`, and cents for
 * `fixed_amount`, like every other amount in this app. `minOrderAmount` and
 * `maxDiscountAmount` are cents too.
 *
 * `showAtCheckout` lists the code under Promotions at checkout. It starts off:
 * a code printed on a flyer for one neighbourhood is the restaurant's to hand
 * out, and listing it to everyone would hand it out for them.
 */
export default extendModel(FrameworkCoupon, {
  belongsTo: ['Business', 'Product'],

  attributes: {
    showAtCheckout: {
      type: 'boolean',
      fillable: true,
      default: false,
      validation: { rule: schema.boolean() },
      factory: () => false,
    },
  },
})
