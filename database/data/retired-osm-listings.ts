// The Los Angeles Office of Finance records Surfside's closure at 23 Windward Avenue.
// Match the former business and its provider node so a successor is still reviewable.
export function isRetiredOsmListing(region: string, sourceId: string, slug: string): boolean {
  return region === 'los-angeles' && sourceId === 'node/5646833317' && slug === 'surfside'
}
