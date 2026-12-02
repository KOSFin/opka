import { createHash } from 'node:crypto'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  prepareEngineRuntimeConfig,
  type EngineRuntimeConfigOptions
} from './engine-runtime-config'
import pinnedCatalog from './engine-model-catalog.json'

// e6e5708 baseline; only gpt-6.2-sol from e84685a2 is added to paid Codex tiers.
const baselineDigests = {
  claude: 'dd29f45c42858d7a50f967ec2f2315c7ab6529fac25c69e6974a0ab4715b006e',
  gemini: 'b2c4cd9d09771381be4312bda2e09bddd49392768a815bd9cfb92ed03b10a726',
  vertex: 'dc9174eda31343136a4915067444b807219cf7bba5df086a3555e4425e5cc49f',
  'gemini-cli': '8ad787a8c4d308198ea8d0f7aeb68c43399a17f21d6ff79fd72966ae3198a946',
  aistudio: '6f6e58c0f8531b95a5290be5855a70b532e6fa069522897f98ecf845bb58051e',
  'codex-free': '77e1a2d4bc7d1bd0216ab749fc1d453ab9df5b22c9902b2b7c90b642444555f6',
  'codex-team': '675580b9686f184a71ed47a0adcd9f63c93a3cbff6cc624531fdbf30813b2d9a',
  'codex-plus': '675580b9686f184a71ed47a0adcd9f63c93a3cbff6cc624531fdbf30813b2d9a',
  'codex-pro': '97c3856f9790a9d1995987da7dcfcb9dcb17e0c8c615af073315f861cb75dfd0',
  kimi: 'ef5a9548c72c153128fc49f5ef54bc705ad6f54c3b233b873c250d69392298ae',
  antigravity: '0f3a7085eee7c81a617a80d6aab6a3da940f2727d9b4fb6306fd0015e2597be1',
  xai: 'd0a58842a049c116c576df7341412ec1773a5e5359eefd85f95df1e4bbf0fedc',
  meta: '8542c9a05e32bbecc4b8c5d05ba4035b10bdd45e78add801dec6ace8c714727a'
} satisfies Record<string, string>
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'opka-pinned-models-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})
function options(): EngineRuntimeConfigOptions {
  const authDirectory = join(root, 'auth')
  mkdirSync(authDirectory, { recursive: true })
  return {
    directory: join(root, 'runtime'),
    port: 18991,
    maxRequestBytes: 16384,
    auth: {
      kind: 'ready-engine-auth',
      directory: authDirectory,
      credentialId: 'fixture',
      prefix: 'fixture'
    },
    assertExclusiveRuntimeDirectory: vi.fn()
  }
}

it('publishes the pinned catalog privately at an absolute local path with exact immutable bytes', () => {
  const input = options()
  const files = prepareEngineRuntimeConfig(input)
  const config = JSON.parse(readFileSync(files.configPath, 'utf8'))
  expect(config.models).toEqual({ catalog: join(files.directory, 'models.json') })
  expect(isAbsolute(config.models.catalog)).toBe(true)
  expect(digest(readFileSync(config.models.catalog))).toBe(
    '32799988559684e1fdb7436f90e2a86b45c5f41753477c797b048d9e8863d648'
  )
  if (process.platform !== 'win32') {
    expect(statSync(config.models.catalog).mode & 0o777).toBe(0o600)
  }
  expect(config.routing.retry['request-retry']).toBe(0)
  expect(config.models).not.toHaveProperty('codex-catalog')
})

it('keeps every pinned catalog baseline section and old model unchanged, including the free tier', () => {
  const paidTiers = new Set(['codex-plus', 'codex-pro', 'codex-team'])
  expect(Object.keys(pinnedCatalog).sort()).toEqual(Object.keys(baselineDigests).sort())
  for (const [section, models] of Object.entries(pinnedCatalog)) {
    const added = models.filter((model) => model.id === 'gpt-6.2-sol')
    expect(added).toHaveLength(paidTiers.has(section) ? 1 : 0)
    if (added.length) {
      expect(added[0]).toMatchObject({ id: 'gpt-6.2-sol', owned_by: 'openai', version: 'gpt-6.2' })
    }
    const oldModels = models.filter((model) => model.id !== 'gpt-6.2-sol')
    expect(digest(JSON.stringify(oldModels))).toBe(
      Object.entries(baselineDigests).find(([name]) => name === section)?.[1]
    )
  }
})

it('recovers only the reserved pinned catalog stage across repeated starts', () => {
  const input = options(),
    files = prepareEngineRuntimeConfig(input)
  writeFileSync(join(files.directory, 'models.json.next'), 'interrupted')
  prepareEngineRuntimeConfig(input)
  expect(readdirSync(files.directory).sort()).toEqual(['config.json', 'models.json'])
  expect(digest(readFileSync(join(files.directory, 'models.json')))).toBe(
    '32799988559684e1fdb7436f90e2a86b45c5f41753477c797b048d9e8863d648'
  )
})

it('preserves the previous pinned catalog and config if publication loses ownership', () => {
  const input = options(),
    files = prepareEngineRuntimeConfig(input)
  const catalog = join(files.directory, 'models.json')
  writeFileSync(catalog, 'previous owned catalog')
  const config = readFileSync(files.configPath)
  let checks = 0
  input.assertExclusiveRuntimeDirectory = () => {
    if (++checks === 3) {
      throw new Error('lease lost')
    }
  }
  expect(() => prepareEngineRuntimeConfig(input)).toThrow('lease lost')
  expect(readFileSync(catalog, 'utf8')).toBe('previous owned catalog')
  expect(readFileSync(files.configPath)).toEqual(config)
  expect(readdirSync(files.directory).sort()).toEqual(['config.json', 'models.json'])
})

it.skipIf(process.platform === 'win32')(
  'refuses pinned catalog links without changing their targets',
  () => {
    const input = options(),
      files = prepareEngineRuntimeConfig(input)
    const catalog = join(files.directory, 'models.json'),
      unrelated = join(root, 'unrelated')
    writeFileSync(unrelated, 'preserve')
    rmSync(catalog)
    symlinkSync(unrelated, catalog)
    expect(() => prepareEngineRuntimeConfig(input)).toThrow('regular owned files')
    expect(readFileSync(unrelated, 'utf8')).toBe('preserve')
  }
)

it('leaves synthetic and enrollment launches on their existing embedded catalogs', () => {
  const input = options()
  input.auth = { kind: 'synthetic-test', upstream: 'http://127.0.0.1:18992/v1' }
  const synthetic = prepareEngineRuntimeConfig(input)
  expect(JSON.parse(readFileSync(synthetic.configPath, 'utf8'))).not.toHaveProperty('models')
  expect(readdirSync(synthetic.directory).sort()).toEqual(['config.json', 'empty-auth'])
  input.auth = { kind: 'device-enrollment', directory: join(root, 'enrollment') }
  const enrollment = prepareEngineRuntimeConfig(input)
  expect(JSON.parse(readFileSync(enrollment.configPath, 'utf8'))).not.toHaveProperty('models')
  expect(readdirSync(enrollment.directory).sort()).toEqual(['config.json', 'empty-auth'])
})
