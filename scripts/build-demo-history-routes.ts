import { PARTNERS } from '../database/data/businesses'
import { demoBuyers, demoHistoryBusinesses } from '../database/data/demo-history'
import { distanceInMeters } from '../app/Actions/Business/geo'
import { coordinates, roadEngine } from '../app/Actions/Delivery/road-routing'

const [profile, address, snapshot, output] = process.argv.slice(2)
if ((profile !== 'car' && profile !== 'bike') || !address || !snapshot || !/^\d{6}$/.test(snapshot) || !output)
  throw new Error('Expected the profile, loopback OSRM origin, snapshot date and output file.')

const vehicleType = profile === 'car' ? 'motor_vehicle' : 'bicycle'
process.env[profile === 'car' ? 'TIPAMI_OSRM_LA_CAR_URL' : 'TIPAMI_OSRM_LA_BIKE_URL'] = address
const engine = roadEngine('los-angeles', vehicleType)
if (!engine)
  throw new Error('Demo history routes require a loopback OSRM engine.')

const routes = []
for (const [index, slug] of demoHistoryBusinesses.entries()) {
  const pickup = PARTNERS.find(business => business.slug === slug)
  const buyer = index % demoBuyers.length
  const dropoff = demoBuyers[buyer]
  if (!pickup || !dropoff)
    throw new Error(`Missing the route endpoints for ${slug}.`)

  const pair = [pickup, dropoff].map(point => `${point.longitude.toFixed(6)},${point.latitude.toFixed(6)}`).join(';')
  const url = new URL(`/route/v1/${engine.profile}/${pair}`, engine.origin)
  url.search = 'overview=full&geometries=geojson&steps=false&generate_hints=false&skip_waypoints=true&radiuses=150;150'
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  if (!response.ok)
    throw new Error(`OSRM could not route ${slug} by ${profile} (${response.status}).`)

  const { code, routes: results } = await response.json()
  const route = results?.[0]
  if (code !== 'Ok' || route?.geometry?.type !== 'LineString' || !Array.isArray(route.geometry.coordinates)
    || !Number.isFinite(route.distance) || route.distance <= 0 || !Number.isFinite(route.duration) || route.duration <= 0)
    throw new Error(`OSRM returned an invalid route for ${slug} by ${profile}.`)

  const points = route.geometry.coordinates.map((point: unknown) =>
    Array.isArray(point) && point.length === 2 ? coordinates(point[1], point[0]) : null,
  ).filter((point: ReturnType<typeof coordinates>) => point !== null)
  const first = points[0]
  const last = points.at(-1)
  if (points.length !== route.geometry.coordinates.length || points.length < 3 || points.length > 500
    || !first || !last || distanceInMeters(pickup, first) > 150 || distanceInMeters(dropoff, last) > 150)
    throw new Error(`OSRM geometry does not match the demo endpoints for ${slug} by ${profile}.`)

  routes.push({
    slug,
    buyer,
    distanceMeters: Math.round(route.distance),
    durationSeconds: Math.ceil(route.duration),
    points: points.map((point: NonNullable<ReturnType<typeof coordinates>>) => [point.latitude, point.longitude]),
  })
  console.log(`${slug} ${profile}: ${points.length} points, ${route.distance} m`)
}

await Bun.write(output, `${JSON.stringify({ snapshot, profile, routes })}\n`)
