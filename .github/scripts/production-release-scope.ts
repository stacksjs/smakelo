import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { HetznerClient, interactiveSshOptions, resolveAttachTarget, siteInstallBase, SystemSshTransport, toInventoryServer } from '@stacksjs/ts-cloud'
import { tsCloud } from '../../config/cloud'

const applicationSites = ['main', 'api', 'dashboard', 'dashboard-api'] as const
const sites = [...applicationSites, 'docs'] as const
type Site = typeof sites[number]
type Releases = Record<Site, string>
const revisionPattern = /^[a-f0-9]{7,40}$/

function git(cwd: string, ...args: string[]) {
  return Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
}

function resolveCommit(cwd: string, revision: string) {
  if (!revisionPattern.test(revision))
    return null
  const result = git(cwd, 'rev-parse', '--verify', `${revision}^{commit}`)
  return result.success ? result.stdout.toString().trim() : null
}

function sameApplication(cwd: string, from: string, to: string) {
  return git(cwd, 'diff', '--no-renames', '--quiet', from, to, '--', '.', ':(exclude,top)docs/**').success
}

function docsCommit(cwd: string, target: string) {
  const commit = resolveCommit(cwd, target)
  if (!commit)
    return null
  const parent = git(cwd, 'rev-parse', '--verify', `${commit}^1`)
  if (!parent.success || !sameApplication(cwd, parent.stdout.toString().trim(), commit)
    || git(cwd, 'diff', '--quiet', `${commit}^1`, commit, '--', 'docs/').exitCode !== 1)
    return null
  return commit
}

export function canDeployDocs(cwd: string, target: string, live: Partial<Releases>) {
  const commit = docsCommit(cwd, target)
  if (!commit)
    return false
  const current = sites.map(site => resolveCommit(cwd, live[site] ?? ''))
  return current.every((revision, index) => revision
    && git(cwd, 'merge-base', '--is-ancestor', revision, commit).success
    && (sites[index] === 'docs' || sameApplication(cwd, revision, commit)))
}

async function readLiveReleases(): Promise<Releases> {
  const owner = tsCloud.cloud?.attachTo
  const token = process.env.HCLOUD_TOKEN
  if (!owner || !token)
    throw new Error('The attached production box requires its owner and Hetzner configuration.')
  const client = new HetznerClient({ apiToken: token })
  const inventory = (await client.listServers()).map(toInventoryServer)
  const target = resolveAttachTarget(inventory, owner, 'production')
  if ('problem' in target || !target.server.ipv4 || target.server.status !== 'running')
    throw new Error('The production owner must resolve to a running Hetzner box with an IPv4 address.')

  const script = sites.map((name) => {
    const appPath = `${siteInstallBase(tsCloud.project.slug, name)}/current`
    if (!/^\/var\/www\/[a-z0-9-]+\/current$/.test(appPath))
      throw new Error('Unexpected production site path.')
    return `if [ -L '${appPath}' ] && [ -d '${appPath}' ]; then printf '%s %s\\n' '${name}' "$(basename "$(readlink -f '${appPath}')")"; fi`
  }).join('\n')
  const sshDir = join(homedir(), '.ssh')
  await mkdir(sshDir, { recursive: true, mode: 0o700 })
  const transport = new SystemSshTransport(interactiveSshOptions({
    user: 'root', identityFile: join(sshDir, 'id_ed25519'), knownHostsFile: join(sshDir, 'known_hosts'), connectTimeoutSec: 10,
  }))
  const output = await transport.exec(target.server.ipv4, script, { timeoutSeconds: 15 })
  const releases = Object.fromEntries(output.trim().split('\n').map(line => line.trim().split(' '))) as Partial<Releases>
  if (sites.some(site => !revisionPattern.test(releases[site] ?? '')))
    throw new Error('Production did not report a release commit for every site.')
  return releases as Releases
}

if (import.meta.main) {
  const [command, target, snapshot] = Bun.argv.slice(2)
  if (!target || !snapshot)
    throw new Error('Provide a target revision and a live release snapshot path.')

  if (command === 'plan') {
    const output = process.env.GITHUB_OUTPUT
    if (!output)
      throw new Error('GITHUB_OUTPUT is required.')
    const live = docsCommit(process.cwd(), target) ? await readLiveReleases().catch(() => null) : null
    if (live && canDeployDocs(process.cwd(), target, live)) {
      await Bun.write(snapshot, JSON.stringify(live))
      await appendFile(output, 'site=docs\n')
      console.log('Deploying docs only. Every application site already has the tested application content.')
    }
    else {
      console.log('Using the full release. The tested revision could not be shown to change only the live documentation.')
    }
  }
  else if (command === 'verify') {
    const before: Releases = await Bun.file(snapshot).json()
    const after = await readLiveReleases()
    if (resolveCommit(process.cwd(), after.docs) !== target || applicationSites.some(site => after[site] !== before[site]))
      throw new Error('The tested docs revision must be live and all application release IDs must remain unchanged.')
    console.log(`Docs serves ${target.slice(0, 7)} and all four application release IDs are unchanged.`)
  }
  else {
    throw new Error('Expected plan or verify.')
  }
}
