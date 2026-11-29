/**
 * The bounds on a change to a placed order.
 *
 * In a file of their own, with nothing imported, because two readers need
 * them: the server, which enforces them (adjustments.ts), and the sheet on the
 * tracking page, which should not offer what will be refused. The page cannot
 * import the file that talks to the database, and a second copy of a limit is
 * a limit that drifts.
 */

/** The smallest and largest tip one change may add, and the most an order may carry. */
export const MIN_TIP_CENTS = 50
export const MAX_TIP_CENTS = 50_000

/** A tip can still be added for this long after the order was handed over. */
export const TIP_WINDOW_MS = 2 * 60 * 60 * 1000

/** How many different lines one addition may carry. */
export const MAX_ADDED_LINES = 20
