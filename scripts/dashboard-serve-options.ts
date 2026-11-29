import { dashboardRenderOptions } from '@stacksjs/actions/dashboard-assets'

// Buddy's release handoff requires both releases to use the assigned port.
Object.assign(dashboardRenderOptions, {
  autoIncrementPort: false,
  reusePort: true,
})
