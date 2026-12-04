import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_OPERATOR_EMAIL, DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { dashboardOrigin } from '../../config/dashboard'

const origin = new URL(Bun.argv[2] ?? dashboardOrigin).origin
const browser = await launch({ shared: false, headless: true, viewport: { width: 1280, height: 900 } })
const { cdp } = browser
const review = 'section[aria-labelledby=marketplace-payment-review]'

try {
  await cdp.send('Page.navigate', { url: `${origin}/login` })
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector("form input[type=email]"))'), 15_000, { label: 'Operations sign-in form' })
  for (const [type, value] of [['email', DEMO_OPERATOR_EMAIL], ['password', DEMO_PASSWORD]] as const) {
    await click(cdp, { selector: `form input[type=${type}]` })
    await cdp.send('Input.insertText', { text: value })
  }
  await click(cdp, { selector: 'form button[type=submit]:not([disabled])', text: 'Sign in' })
  await waitFor(() => cdp.evaluate('location.pathname !== "/login"'), 15_000, { label: 'Demo operator signed in' })

  // Fail once, then hold the retry. All other requests use the live dashboard.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const lookup = window.paymentReviewFixture = { calls: 0, aborted: 0 };
      window.fetch = (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (url.pathname !== '/api/admin/cancellation-payments/by-order/123')
          return request(resource, options);
        lookup.calls += 1;
        if (lookup.calls === 1)
          return Promise.resolve(Response.json({ message: 'Unavailable' }, { status: 503 }));
        return new Promise((_, reject) => {
          options?.signal?.addEventListener('abort', () => {
            lookup.aborted += 1;
            reject(options.signal.reason);
          }, { once: true });
        });
      };
    })()`,
  })
  await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=paymentReview&orderId=123&locale=en` })
  await waitFor(() => cdp.evaluate(`
    window.paymentReviewFixture?.calls > 0 &&
      Array.from(document.querySelectorAll('#marketplace-cancellation-result p')).some(
        line => line.getClientRects().length && line.textContent.includes('could not be loaded')
      )
  `), 20_000, { label: 'Payment Review displays an unavailable lookup' })
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.calls'), 1, 'The deep link looks up the order once')

  await click(cdp, { selector: `${review} button`, text: 'Refresh' })
  await waitFor(() => cdp.evaluate('window.paymentReviewFixture.calls === 2'), 10_000, { label: 'Refresh retries the unavailable lookup' })
  await click(cdp, { selector: `${review} form button`, text: 'Clear search' })
  await waitFor(() => cdp.evaluate(`
    window.paymentReviewFixture.aborted === 1 &&
      !new URLSearchParams(location.search).has('orderId') &&
      !document.querySelector('#marketplace-cancellation-result')?.getClientRects().length
  `), 10_000, { label: 'Clear search cancels and clears the pending lookup' })
  console.log('Marketplace Payment Review retried and canceled a failed order lookup.')
}
finally {
  await browser.close()
}
