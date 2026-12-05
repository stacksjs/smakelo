import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { Window } from 'very-happy-dom'

const win = new Window({ url: 'https://tipami.test/' }) as any
const domKeys = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'SVGElement',
  'Element',
  'Node',
  'Event',
  'CustomEvent',
  'MouseEvent',
  'MutationObserver',
  'ResizeObserver',
  'getComputedStyle',
  'matchMedia',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const

const previous = new Map<string, PropertyDescriptor | undefined>()
for (const key of domKeys) {
  previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  const value = key === 'window'
    ? win
    : key === 'getComputedStyle'
      ? win.getComputedStyle.bind(win)
      : key === 'matchMedia'
      ? ((query: string) => ({
          matches: false,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }))
      : key === 'requestAnimationFrame'
        ? ((cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number)
        : key === 'cancelAnimationFrame'
          ? ((id: number) => clearTimeout(id))
          : win[key]
  if (value !== undefined)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
}

const { deliveryBasemapStyle, DARK, LIGHT } = await import('../../resources/functions/basemap-style')
const { basemap, MAX_ZOOM, TILES } = await import('../../resources/functions/map')
const { setupPinMap } = await import('../../resources/lib/pin-map')
const { setupTrackingMap } = await import('../../resources/lib/tracking-map')
const { TsMap, vectorTileLayer } = await import('ts-maps')

function makeHost(): HTMLElement {
  const el = document.createElement('div')
  el.style.width = '400px'
  el.style.height = '320px'
  document.body.appendChild(el)
  return el
}

afterEach(() => {
  delete document.documentElement.dataset.theme
  document.body.replaceChildren()
})

afterAll(() => {
  for (const [key, desc] of previous) {
    if (desc)
      Object.defineProperty(globalThis, key, desc)
    else
      delete (globalThis as any)[key]
  }
})

describe('Tipami map UIs powered by ts-maps delivery style', () => {
  test('basemap styles target self-hosted z14 tiles with architectural buildings, uppercase streets, and muted POIs', () => {
    expect(TILES).toBe('/api/tiles/{z}/{x}/{y}.pbf')
    expect(MAX_ZOOM).toBe(14)

    const light = deliveryBasemapStyle('light', TILES, MAX_ZOOM)
    const dark = deliveryBasemapStyle('dark', TILES, MAX_ZOOM)

    expect((light.sources.basemap as any).tiles).toEqual([TILES])
    expect((light.sources.basemap as any).maxzoom).toBe(14)
    expect((light.sources.basemap as any).tileSize).toBe(256)

    const building = light.layers.find((l: any) => l.id === 'building') as any
    expect(building.type).toBe('fill')
    expect(building.paint['fill-color']).toBe(LIGHT.buildings)
    expect(building.paint['fill-outline-color']).toBe(LIGHT.buildingOutline)

    const roadLabel = light.layers.find((l: any) => l.id === 'road-label') as any
    expect(roadLabel.layout['text-transform']).toBe('uppercase')

    const darkBg = dark.layers.find((l: any) => l.id === 'background') as any
    expect(darkBg.paint['background-color']).toBe(DARK.background)
  })

  test('basemap synchronizes light and dark themes with documentElement data-theme', async () => {
    document.documentElement.dataset.theme = 'light'
    const host = makeHost()
    const map = new TsMap(host, { center: [34.017, -118.463], zoom: 17, zoomControl: false, attributionControl: false, zoomAnimation: false })
    basemap(vectorTileLayer, map, host)

    expect(host.classList.contains('tsmap-dark')).toBe(false)
    expect(map.getStyle()?.name).toBe('ts-maps delivery light')

    document.documentElement.dataset.theme = 'dark'
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(host.classList.contains('tsmap-dark')).toBe(true)
    expect(map.getStyle()?.name).toBe('ts-maps delivery dark')

    map.remove()
  })

  test('setupPinMap renders ts-maps PinIcon for both checkout preview and pin editor', () => {
    const previewHost = makeHost()
    const preview = setupPinMap(previewHost, { latitude: 34.017, longitude: -118.463 }, { editable: false })
    expect(previewHost.querySelector('.tsmap-pin-icon-pin')).not.toBeNull()
    expect(previewHost.querySelector('.tsmap-pin-head')).not.toBeNull()
    preview.dispose()

    const editorHost = makeHost()
    const editor = setupPinMap(editorHost, { latitude: 34.017, longitude: -118.463 }, { editable: true })
    expect(editorHost.querySelector('.pin-fixed.tsmap-pin-icon-pin')).not.toBeNull()
    editor.dispose()
  })

  test('setupTrackingMap mounts marker-anchored callout, updates status live, and adds circular recenter control', () => {
    const host = makeHost()
    const tracking = setupTrackingMap(
      host,
      { name: 'Ban Ban Burger', latitude: 34.041, longitude: -118.442 },
      { latitude: 34.017, longitude: -118.463 },
      'Back House',
      '/api/orders/track/test/route',
      () => {},
      { initialStatus: 'Order received', recenterLabel: 'Recenter map' },
    )
    expect(tracking).not.toBeNull()
    expect(host.querySelector('.tsmap-callout-title')?.textContent).toBe('Ban Ban Burger')
    expect(host.querySelector('.tsmap-callout-subtitle')?.textContent).toBe('Order received')
    expect(host.querySelector('.tsmap-pin-dot')).not.toBeNull()
    expect(host.querySelector('.tsmap-control-recenter-circle')).not.toBeNull()

    tracking!.setBusinessStatus('Preparing')
    expect(host.querySelector('.tsmap-callout-subtitle')?.textContent).toBe('Preparing')

    tracking!.dispose()
  })
})
