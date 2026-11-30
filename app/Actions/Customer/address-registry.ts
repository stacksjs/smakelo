import { Database } from 'bun:sqlite'
import { fetchWithBudget } from '@stacksjs/http'
import { projectPath } from '@stacksjs/path'
import { GeocoderChain, NominatimGeocoder, PhotonGeocoder } from 'ts-maps/services'

export interface DeliveryAddress {
  line: string
  city: string
  postalCode: string
  latitude: number
  longitude: number
}

interface AddressInput {
  line: string
  city: string
  postalCode: string
}

const countyAddressPoints = 'https://rpgis.isd.lacounty.gov/arcgis/rest/services/GISNET/GISNET_Public/MapServer/402/query'
const nrwAddressPoints = 'https://ogc-api.nrw.de/gebref/v1/collections/gebref/items'
let venturaIndex: Database | undefined
let globalGeocoder: GeocoderChain | undefined

function openGeocoder(): GeocoderChain {
  globalGeocoder ??= new GeocoderChain([
    new PhotonGeocoder({
      baseUrl: process.env.TIPAMI_PHOTON_URL || 'https://photon.komoot.io',
    }),
    new NominatimGeocoder({
      baseUrl: process.env.TIPAMI_NOMINATIM_URL || 'https://nominatim.openstreetmap.org',
      userAgent: 'Tipami/1.0 (https://tipami.org)',
    }),
  ], { fallThroughOnEmpty: true })
  return globalGeocoder
}

const streetAbbreviations: Record<string, string> = {
  avenue: 'ave',
  boulevard: 'blvd',
  circle: 'cir',
  court: 'ct',
  drive: 'dr',
  highway: 'hwy',
  lane: 'ln',
  parkway: 'pkwy',
  place: 'pl',
  road: 'rd',
  street: 'st',
  terrace: 'ter',
  way: 'way',
  north: 'n',
  east: 'e',
  south: 's',
  west: 'w',
}

export async function addressFromRegistry(market: string, address: AddressInput): Promise<DeliveryAddress | null> {
  if (market === 'los-angeles')
    return await losAngelesAddress(address)
  if (market === 'nordrhein-westfalen')
    return await nrwAddress(address)
  if (market && process.env.TIPAMI_ENABLE_OPEN_GEOCODER === 'true')
    return await openCityAddress(address)
  return null
}

/**
 * Multi-city fallback backed by `ts-maps`'s zero-dependency `GeocoderChain`
 * (Photon + Nominatim) so new markets work without custom county SQLite files.
 */
export async function openCityAddress(address: AddressInput): Promise<DeliveryAddress | null> {
  const query = [address.line.trim(), address.city.trim(), address.postalCode.trim()].filter(Boolean).join(', ')
  if (!query)
    return null
  const results = await openGeocoder().search(query, { limit: 3 })
  const houseMatch = /^(\d{1,8}[a-z]?)\s+|\s+(\d{1,8}[a-z]?)$/i.exec(address.line.trim())
  const wantedHouse = (houseMatch?.[1] ?? houseMatch?.[2] ?? '').toLowerCase()

  for (const candidate of results) {
    const props = (candidate.properties ?? {}) as Record<string, unknown>
    const house = String(props.house_number ?? props.housenumber ?? '').toLowerCase()
    if (wantedHouse && house && house !== wantedHouse)
      continue
    const verified: DeliveryAddress = {
      line: address.line.trim(),
      city: String(props.city ?? props.town ?? props.village ?? address.city).trim(),
      postalCode: String(props.postcode ?? address.postalCode).trim(),
      latitude: candidate.center.lat,
      longitude: candidate.center.lng,
    }
    if (validAddressPoint(verified))
      return verified
  }
  return null
}

async function losAngelesAddress({ line, city, postalCode }: AddressInput): Promise<DeliveryAddress | null> {
  const parts = /^(\d{1,8})([a-z]?)\s+(.+)$/i.exec(line)
  if (!parts || !/^\d{5}$/.test(postalCode))
    return null

  const [, number = '', suffix = '', street = ''] = parts
  const houseNumber = number + suffix.toUpperCase()
  const addressStreet = normalizeUsStreet(street)
  const ventura = venturaAddresses(houseNumber, addressStreet, city, postalCode)
  if (ventura.length)
    return uniquePoint(ventura)

  const query = new URLSearchParams({
    where: `Number = '${number}' AND ZipCode = '${postalCode}' AND UnitName IS NULL`,
    outFields: 'FullName,NumberSuffix,ZipCode,PostComm1,PostComm2,PostComm3,LegalComm',
    resultRecordCount: '150',
    outSR: '4326',
    f: 'json',
  })
  const result = await registryResponse(countyAddressPoints, query) as {
    error?: unknown
    exceededTransferLimit?: boolean
    features?: Array<{
      attributes: Record<string, string | null>
      geometry: { x: number, y: number }
    }>
  }
  if (result.error || !Array.isArray(result.features) || result.exceededTransferLimit)
    throw new Error('Los Angeles County address results are unavailable.')

  const matches = result.features.flatMap(({ attributes, geometry }) => {
    const { FullName, NumberSuffix, ZipCode, PostComm1, PostComm2, PostComm3, LegalComm } = attributes
    const cityMatch = [PostComm1, PostComm2, PostComm3, LegalComm]
      .find(candidate => candidate && comparison(candidate) === comparison(city))
    if (!FullName || !cityMatch || NumberSuffix?.toUpperCase() !== houseNumber
      || ZipCode !== postalCode || normalizeUsStreet(FullName) !== addressStreet)
      return []

    return [{
      line: `${NumberSuffix} ${FullName}`,
      city: cityMatch,
      postalCode,
      latitude: geometry.y,
      longitude: geometry.x,
    }]
  })
  return uniquePoint(matches)
}

function venturaAddresses(houseNumber: string, street: string, city: string, postalCode: string): DeliveryAddress[] {
  venturaIndex ??= new Database(projectPath('app/Data/ventura-addresses.sqlite3'), { readonly: true, strict: true })
  return venturaIndex.query<{
    street: string
    city: string
    municipality: string
    longitude: number
    latitude: number
  }, [string, string]>(`
    SELECT street, city, municipality, longitude, latitude
    FROM address_points
    WHERE postal_code = ? AND house_number = ?
  `).all(postalCode, houseNumber).flatMap((address) => {
    if (normalizeUsStreet(address.street) !== street)
      return []

    const matchingCity = [address.city, address.municipality]
      .find(candidate => candidate && comparison(candidate) === comparison(city))
    if (!matchingCity)
      return []

    return [{
      line: `${houseNumber} ${address.street}`,
      city: matchingCity,
      postalCode,
      latitude: address.latitude,
      longitude: address.longitude,
    }]
  })
}

async function nrwAddress({ line, city }: AddressInput): Promise<DeliveryAddress | null> {
  const parts = /^(.+?)\s+(\d{1,8})\s*([a-z]?)$/i.exec(line)
  if (!parts)
    return null

  const [, street = '', number = '', suffix = ''] = parts
  const streetName = street.replace(/str\.$/i, 'straße')
  const literal = (value: string) => `'${value.replace(/'/g, "''")}'`
  const query = new URLSearchParams({
    filter: [
      `CASEI(gmd) = CASEI(${literal(city)})`,
      `CASEI(str) = CASEI(${literal(streetName)})`,
      `hnr = ${literal(number)}`,
      `CASEI(adz) = CASEI(${literal(suffix)})`,
      "qua = 'A'",
    ].join(' AND '),
    'filter-lang': 'cql2-text',
    limit: '2',
    f: 'json',
  })
  const result = await registryResponse(nrwAddressPoints, query) as {
    numberMatched?: number
    features?: Array<{
      properties: { str: string, hnr: string, adz: string, gmd: string }
      geometry: { type: string, coordinates: number[] }
    }>
  }
  if (!Array.isArray(result.features))
    throw new Error('Geobasis NRW address results are unavailable.')
  const match = result.features[0]
  if (result.numberMatched !== 1 || !match || result.features.length !== 1)
    return null

  const { properties, geometry } = match
  const [longitude, latitude] = geometry.coordinates
  if (geometry.type !== 'Point' || typeof latitude !== 'number' || typeof longitude !== 'number')
    return null

  return uniquePoint([{
    line: `${properties.str} ${properties.hnr}${properties.adz}`,
    city: properties.gmd,
    postalCode: '',
    latitude,
    longitude,
  }])
}

async function registryResponse(endpoint: string, query: URLSearchParams): Promise<unknown> {
  const result = await fetchWithBudget(`${endpoint}?${query}`, { timeoutMs: 6000 })
  if (!result.ok)
    throw new Error('Delivery address registry request failed.')
  return await result.json()
}

function comparison(value: string): string {
  return value.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ')
}

function normalizeUsStreet(value: string): string {
  return comparison(value).replace(/\./g, '').split(' ')
    .map(word => Object.hasOwn(streetAbbreviations, word) ? streetAbbreviations[word] : word).join(' ')
}

function uniquePoint(matches: DeliveryAddress[]): DeliveryAddress | null {
  const [first] = matches
  if (!first || !validAddressPoint(first))
    return null
  return matches.every(match => match.latitude === first.latitude && match.longitude === first.longitude) ? first : null
}

export function validAddressPoint(position: { latitude: unknown, longitude: unknown }): position is { latitude: number, longitude: number } {
  const { latitude, longitude } = position
  return typeof latitude === 'number' && typeof longitude === 'number'
    && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && (latitude !== 0 || longitude !== 0)
}
