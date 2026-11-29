import { Action } from '@stacksjs/actions/runtime'
import socialCallback from '../../../storage/framework/defaults/app/Actions/Auth/SocialCallbackAction'

export default new Action({
  name: 'SocialCallbackAction',
  description: 'Returns storefront OAuth errors to the Tipami account page.',
  async handle(request) {
    const result = await socialCallback.handle(request)
    if (result instanceof Response && result.status === 302) {
      const location = result.headers.get('Location')
      if (location?.startsWith('/login?social_error='))
        result.headers.set('Location', '/account?social_error=1')
    }
    return result
  },
})
