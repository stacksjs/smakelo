const formerLosAngelesListings = new Map([
  ['surfside', 'node/5646833317'],
  ['plan-check', 'node/8356082493'],
  ['green-olive', 'node/5444430428'],
  ['cafe-venice', 'node/5695534771'],
])

interface DirectoryIdentity {
  slug: string
  sourceId?: string
  latitude: number
  longitude: number
}

export function isRetiredOsmListing(region: string, listing: DirectoryIdentity): boolean {
  if (region === 'los-angeles') {
    const formerSourceId = formerLosAngelesListings.get(listing.slug)
    // The preserved legacy seed snapshot predates provider IDs.
    return formerSourceId !== undefined && (listing.sourceId === undefined || listing.sourceId === formerSourceId)
  }

  // The former Ellenbeek bakery has no verified provider ID.
  return region === 'wuppertal' && listing.slug === 'wuppertal-richrather-muhle'
    && Math.abs(listing.latitude - 51.284769) < 0.0001
    && Math.abs(listing.longitude - 7.049407) < 0.0001
}
