const supportedLockfileVersion = 2
const bunVersion = (await Bun.file(new URL('../../.bun-version', import.meta.url)).text()).trim()
const lockfile = await Bun.file(new URL('../../bun.lock', import.meta.url)).text()
const lockfileVersion = Number(lockfile.match(/^\s*"lockfileVersion"\s*:\s*(\d+)/m)?.[1])

if (lockfileVersion !== supportedLockfileVersion) {
  console.error(`Regenerate bun.lock with the pinned Bun ${bunVersion}. CI expects lockfile version ${supportedLockfileVersion}.`)
  process.exitCode = 1
}
else {
  console.log(`Bun ${bunVersion} can read lockfile version ${lockfileVersion}.`)
}
