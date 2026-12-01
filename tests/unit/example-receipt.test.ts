import { describe, expect, test } from 'bun:test'
import { exampleDeliveryReceipt } from '../../app/Actions/Order/example-receipt'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

describe('home delivery receipt example', () => {
  test('shows US sales tax in the total and German VAT as already included', async () => {
    database.seed('markets', [
      factory.market({ slug: 'us-example', currency: 'usd', tax_mode: 'exclusive', default_tax_rate: 8.25 }),
      factory.market({ slug: 'de-example', currency: 'eur', tax_mode: 'inclusive', default_tax_rate: 19 }),
      factory.market({ slug: 'inactive-example', is_active: 0 }),
    ])

    const before = process.env.PLATFORM_FEE_PERCENT
    process.env.PLATFORM_FEE_PERCENT = '10'
    try {
      const us = await exampleDeliveryReceipt('us-example', 'en')
      expect(us).toMatchObject({ meal: '$24.00', service: '$2.40', delivery: '$4.69', tax: '$2.56', total: '$33.65', taxIncluded: false })
      const de = await exampleDeliveryReceipt('de-example', 'de')
      expect(de).toMatchObject({ meal: '24,00\u00A0€', service: '2,40\u00A0€', delivery: '4,69\u00A0€', tax: '4,96\u00A0€', total: '31,09\u00A0€', taxIncluded: true })
      expect(await exampleDeliveryReceipt('inactive-example', 'nl')).toBeNull()
    }
    finally {
      if (before === undefined)
        delete process.env.PLATFORM_FEE_PERCENT
      else
        process.env.PLATFORM_FEE_PERCENT = before
    }
  })
})
