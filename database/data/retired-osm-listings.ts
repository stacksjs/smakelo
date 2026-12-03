// The Los Angeles Office of Finance records Surfside's closure at 23 Windward Avenue.
// The preserved legacy seed snapshot predates provider IDs.
export function isRetiredOsmListing(region: string, sourceId: string | undefined, slug: string): boolean {
  return region === 'los-angeles' && slug === 'surfside' && (sourceId === undefined || sourceId === 'node/5646833317')
}
