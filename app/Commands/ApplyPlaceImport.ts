import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { applyDirectoryImport, readDirectorySnapshot, reviewDirectoryImport } from '../Actions/Admin/directory-import'

export default defineCommand({
  name: 'import:places:review <file>',
  description: 'Preview and apply selected directory changes from an OpenStreetMap snapshot',
  options: {
    '--only <ids>': 'Comma-separated provider IDs to review or apply',
    '--apply <revision>': 'Apply the explicitly selected rows from this reviewed revision',
  },
  async handle(options, file) {
    const input = Bun.file(file)
    if (!await input.exists() || input.size > 2_000_000)
      throw new Error('Choose an existing snapshot smaller than 2 MB.')
    const snapshot = readDirectorySnapshot(await input.json())
    const only = options.only === undefined ? [] : options.only.split(',').map(value => value.trim())
    if (only.some(value => !value) || new Set(only).size !== only.length)
      throw new Error('List each selected provider ID once.')

    const result = options.apply
      ? await applyDirectoryImport(snapshot, only, options.apply)
      : await reviewDirectoryImport(snapshot, only)
    await printAsync(JSON.stringify(result, null, 2))
  },
})
