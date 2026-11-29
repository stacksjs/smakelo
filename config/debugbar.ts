/**
 * **Debugbar**
 *
 * The request inspector Stacks draws at the foot of each page in development.
 * It is off in production whatever this file says: the framework decides that
 * from the environment before it reads any of this.
 *
 * The only thing configured here is who "Sign in as" offers. The seeded
 * accounts used to be listed on the sign-in page itself, password and all.
 * Moving between a merchant, a farm, a courier and operations is a
 * development need, so it lives in the development tool.
 *
 * A plain object rather than `defineDebugbar()`, so the file also loads on a
 * Stacks release that predates the debugbar and simply ignores it.
 */
export default {
  signInAs: {
    enabled: true,

    // Imported when asked for, not at the top: config loads before the
    // database is ready, and the listing reads the users table.
    users: async () => {
      const { demoAccounts } = await import('../app/Actions/Account/surfaces')

      return (await demoAccounts()).map(account => ({
        id: account.id,
        name: account.name,
        email: account.email,
        badge: account.isAdmin ? 'operations' : account.role,
        description: account.runs.join(', '),
      }))
    },

    // Where resources/functions/session.ts keeps the bearer.
    tokenStorageKey: 'smakelo.auth',
  },
}
