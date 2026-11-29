import { Database } from 'bun:sqlite'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parse } from 'csv-parse'

const fields = [
  'State',
  'County',
  'Placement',
  'Lifecycle',
  'AddrClass',
  'SubAddress',
  'AddNo_Full',
  'StNam_Full',
  'Inc_Muni',
  'Post_City',
  'Zip_Code',
  'Longitude',
  'Latitude',
] as const

type AddressRow = Record<(typeof fields)[number], string>

const [, , release, destination] = process.argv
if (!release || !/^r\d+$/.test(release) || !destination)
  throw new Error('Usage: bun scripts/build-ventura-addresses.ts <release> <destination> < source.csv')

const output = resolve(destination)
const temporary = await mkdtemp(join(dirname(output), '.ventura-addresses-'))
const building = join(temporary, 'ventura-addresses.sqlite')

try {
  const db = new Database(building, { create: true, strict: true })
  try {
    db.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE address_points (
        postal_code TEXT NOT NULL,
        house_number TEXT NOT NULL,
        street TEXT NOT NULL,
        city TEXT NOT NULL,
        municipality TEXT NOT NULL,
        longitude REAL NOT NULL,
        latitude REAL NOT NULL,
        PRIMARY KEY (postal_code, house_number, street, city, municipality, longitude, latitude)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE dataset (
        release TEXT NOT NULL,
        source_rows INTEGER NOT NULL,
        address_points INTEGER NOT NULL
      ) STRICT;
      BEGIN;
    `)

    let sourceRows = 0
    const wanted = new Set<string>(fields)
    const rows = parse<AddressRow>({
      bom: true,
      skip_empty_lines: true,
      columns: (header) => {
        for (const field of fields) {
          if (header.filter(name => name === field).length !== 1)
            throw new Error(`NAD column is missing or repeated: ${field}`)
        }
        return header.map(name => wanted.has(name) ? name as keyof AddressRow : false)
      },
      on_record: (row) => {
        sourceRows++
        if (row.State !== 'CA' || row.County !== 'Ventura' || row.Placement !== 'Structure - Rooftop')
          return null

        const lifecycle = row.Lifecycle.trim().toLowerCase()
        return row.AddrClass === 'Numbered Thoroughfare Address' && !row.SubAddress.trim()
          && (!lifecycle || lifecycle === 'current' || lifecycle === 'active') ? row : null
      },
    })
    const insert = db.query('INSERT OR IGNORE INTO address_points VALUES (?, ?, ?, ?, ?, ?, ?)')
    const read = async () => {
      for await (const row of rows as AsyncIterable<AddressRow>) {
        const number = row.AddNo_Full.trim().toUpperCase()
        const street = row.StNam_Full.trim()
        const city = row.Post_City.trim()
        const municipality = row.Inc_Muni.trim()
        const zip = row.Zip_Code.trim()
        const longitude = Number(row.Longitude)
        const latitude = Number(row.Latitude)

        if (/^\d{1,8}[A-Z]?$/.test(number) && /^\d{5}$/.test(zip)
          && street && (city || municipality)
          && longitude > -121 && longitude < -118 && latitude > 33 && latitude < 36)
          insert.run(zip, number, street, city, municipality, longitude, latitude)
      }
    }
    await Promise.all([pipeline(process.stdin, rows), read()])

    const count = db.query<{ count: number }, []>('SELECT count(*) AS count FROM address_points').get()!.count
    if (!count)
      throw new Error('The NAD import did not contain any Ventura rooftop address points.')

    db.query('INSERT INTO dataset VALUES (?, ?, ?)').run(release, sourceRows, count)
    db.exec('COMMIT')
    if (db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check !== 'ok')
      throw new Error('The Ventura address index failed SQLite verification.')

    console.log(JSON.stringify({ release, sourceRows, addressPoints: count }))
  }
  finally {
    db.close()
  }
  await rename(building, output)
}
finally {
  await rm(temporary, { force: true, recursive: true })
}
