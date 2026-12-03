import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canDeployDocs } from '../../.github/scripts/production-release-scope'

let repo: string
let original: string
let application: string
let documentation: string
let newer: string

function git(...args: string[]) {
  const result = Bun.spawnSync(['git', ...args], { cwd: repo })
  if (!result.success)
    throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

function commit(message: string) {
  git('add', '.')
  git('-c', 'user.name=Tipami Tests', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message)
  return git('rev-parse', 'HEAD')
}

function live(revision: string) {
  return { main: revision, api: revision, dashboard: revision, 'dashboard-api': revision, docs: revision }
}

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'tipami-release-scope-'))
  git('init', '-q')
  await mkdir(join(repo, 'docs'))
  await Bun.write(join(repo, 'app.ts'), 'original')
  await Bun.write(join(repo, 'docs', 'index.md'), 'Original docs')
  original = commit('Original release')
  await Bun.write(join(repo, 'app.ts'), 'application update')
  application = commit('Application release')
  await Bun.write(join(repo, 'docs', 'index.md'), 'Generated docs')
  documentation = commit('Docs publication')
  await Bun.write(join(repo, 'docs', 'index.md'), 'Newer docs')
  newer = commit('Newer docs publication')
})

afterAll(async () => {
  if (repo)
    await rm(repo, { recursive: true, force: true })
})

test('ships only docs when the tested application is already live, including retries', () => {
  expect(canDeployDocs(repo, documentation, live(application.slice(0, 7)))).toBe(true)
  expect(canDeployDocs(repo, documentation, { ...live(application), docs: documentation })).toBe(true)
})

test('keeps the full deploy if generated docs land before an application site catches up', () => {
  expect(canDeployDocs(repo, documentation, live(original))).toBe(false)
  expect(canDeployDocs(repo, documentation, { ...live(application), 'dashboard-api': original })).toBe(false)
})

test('requires exact live ancestry before treating a run as docs-only', () => {
  expect(canDeployDocs(repo, documentation, { ...live(application), docs: newer })).toBe(false)
  expect(canDeployDocs(repo, documentation, { ...live(application), api: 'not-a-revision' })).toBe(false)
  expect(canDeployDocs(repo, documentation, { main: application, docs: application })).toBe(false)
})

test('application commits continue through the full deploy', () => {
  expect(canDeployDocs(repo, application, live(application))).toBe(false)
})
