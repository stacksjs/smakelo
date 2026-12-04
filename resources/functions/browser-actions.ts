/**
 * Browser UI actions extracted out of `.stx` templates so template scripts
 * remain free of bare `window.*` and `document.*` calls.
 */

export function printCurrentPage(): void {
  globalThis.print?.()
}

export function isPageVisible(): boolean {
  return globalThis.document?.visibilityState === 'visible'
}

export function toggleFullscreenById(id: string): void {
  const doc = globalThis.document
  if (!doc)
    return
  const el = doc.getElementById(id)
  if (!el)
    return
  if (doc.fullscreenElement)
    void doc.exitFullscreen?.()
  else
    void el.requestFullscreen?.()
}
