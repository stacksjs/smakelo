export function reviewPathFor(businessSlug: string): string {
  return `/places/${encodeURIComponent(businessSlug)}#reviews`
}
