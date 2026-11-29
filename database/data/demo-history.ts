// Individual CAMS address points, stored with the same precision as checkout.
// Keeping the fixtures here lets a clean deployment seed without a network call.
export const demoBuyers = [
  { name: 'Dana Whitlock', line: '1453 7th St', city: 'Santa Monica', postalCode: '90401', latitude: 34.01778203492206, longitude: -118.49081307978128 },
  { name: 'Marcus Bell', line: '1453 10th St', city: 'Santa Monica', postalCode: '90401', latitude: 34.02014397570555, longitude: -118.48793410852272 },
  { name: 'Yuki Tanaka', line: '2301 Wilshire Blvd', city: 'Santa Monica', postalCode: '90403', latitude: 34.03370322648248, longitude: -118.48081789174981 },
  { name: 'Aisha Rahman', line: '11640 San Vicente Blvd', city: 'Los Angeles', postalCode: '90049', latitude: 34.0536945376053, longitude: -118.46308106813417 },
  { name: 'Peter Lindqvist', line: '1453 6th St', city: 'Santa Monica', postalCode: '90401', latitude: 34.01707322667408, longitude: -118.49171080548594 },
]

export const demoHistoryBusinesses = ['marisol-cocina', 'little-bird-ramen', 'the-salted-anchor', 'fog-and-filter', 'nonna-pia', 'golden-hour-diner', 'ember-coffee-roasters', 'saffron-and-sumac'] as const
