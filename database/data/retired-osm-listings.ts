const formerLosAngelesListings = new Map([
  ['surfside', 'node/5646833317'],
  ['plan-check', 'node/8356082493'],
])

// The preserved legacy seed snapshot predates provider IDs.
export function isRetiredOsmListing(region: string, sourceId: string | undefined, slug: string): boolean {
  const formerSourceId = formerLosAngelesListings.get(slug)
  return region === 'los-angeles' && formerSourceId !== undefined && (sourceId === undefined || sourceId === formerSourceId)
}
