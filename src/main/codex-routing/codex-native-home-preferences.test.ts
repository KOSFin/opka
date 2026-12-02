import { afterEach, expect, it as vitestIt } from 'vitest'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { prepareCodexNativeHome } from './codex-native-home'
import { recoverCodexNativeHomeConfig } from './codex-native-home-recovery'
import { inspectCodexNativeHomeConfig } from './codex-native-home-inspection'
import { CodexNativeHomeManifestSchema } from './codex-native-home-manifest'
import { CodexNativeHomeRecoveryRequestSchema } from '../../shared/native-codex-home-recovery-contract'

const it = vitestIt.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

async function fixture(profile?: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-home-preferences-')))
  roots.push(root)
  const sourceHome = join(root, 'source')
  const storageRoot = join(root, 'storage')
  const homeDirectory = join(storageRoot, 'native')
  await mkdir(sourceHome, { mode: 0o700 })
  await mkdir(storageRoot, { mode: 0o700 })
  const options = {
    sourceHome,
    storageRoot,
    homeDirectory,
    context: { nativeVersion: '0.166.0' as const, ...(profile ? { profile } : {}) },
    assertExclusive() {}
  }
  const file = profile ? `${profile}.config.toml` : 'config.toml'
  await writeFile(join(sourceHome, 'config.toml'), '', { mode: 0o600 })
  const source = join(sourceHome, file)
  const owned = join(homeDirectory, file)
  const manifest = join(homeDirectory, '.opka-native-home.json')
  const prepare = () => prepareCodexNativeHome({ ...options })
  const recover = async (choices: { model: 'source' | 'owned' }) => {
    const inspection = await inspectCodexNativeHomeConfig(options)
    const entry = inspection.files?.find((entry) => entry.file === file)
    const request = CodexNativeHomeRecoveryRequestSchema.parse(entry?.requestTemplate)
    await recoverCodexNativeHomeConfig({
      ...options,
      request: { ...request, choices, trustedProjects: [] }
    })
  }
  return { options, file, source, owned, manifest, prepare, recover }
}

it.each([undefined, 'work'])(
  'reconciles repeated disjoint edits after restart for profile %s without touching history/auth',
  async (profile) => {
    const f = await fixture(profile)
    await writeFile(f.source, 'model="first"\nservice_tier="priority"\n')
    await f.prepare()
    const suffix =
      '\n# owned comment\n[features]\nowned=true\n[projects."synthetic"]\ntrust_level="untrusted"\n'
    await appendFile(f.owned, suffix)
    const history = join(f.options.homeDirectory, 'history.jsonl')
    const auth = join(f.options.homeDirectory, 'auth.json')
    await writeFile(history, 'synthetic history\n')
    await writeFile(auth, 'synthetic auth sentinel\n')
    for (const model of ['second', 'third', 'fourth']) {
      await appendFile(f.owned, `# owned edit before ${model}\n`)
      await writeFile(f.source, `model="${model}"\nservice_tier="priority"\n`)
      await f.prepare()
      await prepareCodexNativeHome({ ...f.options })
      expect(parse(await readFile(f.owned, 'utf8')).model).toBe(model)
      expect(await readFile(f.owned, 'utf8')).toContain(suffix)
      expect(await readFile(f.source, 'utf8')).toBe(`model="${model}"\nservice_tier="priority"\n`)
    }
    expect(await readFile(history, 'utf8')).toBe('synthetic history\n')
    expect(await readFile(auth, 'utf8')).toBe('synthetic auth sentinel\n')
  }
)

it('keeps an explicit owned preference across later source edits and restart', async () => {
  const f = await fixture()
  await writeFile(f.source, 'model="first"\n')
  await f.prepare()
  await writeFile(f.owned, (await readFile(f.owned, 'utf8')).replace('"first"', '"owned"'))
  await writeFile(f.source, 'model="second"\n')
  const before = await Promise.all([readFile(f.owned), readFile(f.manifest)])
  await expect(f.prepare()).rejects.toMatchObject({ code: 'native_cli_config_conflict' })
  expect(await Promise.all([readFile(f.owned), readFile(f.manifest)])).toEqual(before)
  await f.recover({ model: 'owned' })
  for (const model of ['third', 'fourth']) {
    await writeFile(f.source, `model="${model}"\nservice_tier="priority"\n`)
    await f.prepare()
    expect(parse(await readFile(f.owned, 'utf8')).model).toBe('owned')
    expect(parse(await readFile(f.owned, 'utf8')).service_tier).toBe('priority')
  }
  await f.recover({ model: 'source' })
  await writeFile(f.source, 'model="fifth"\nservice_tier="priority"\n')
  await f.prepare()
  expect(parse(await readFile(f.owned, 'utf8')).model).toBe('fifth')
})

it('recovers legacy metadata through the product API and permits later compatible changes', async () => {
  const f = await fixture()
  await writeFile(f.source, 'model="first"\n')
  await f.prepare()
  const manifest = CodexNativeHomeManifestSchema.parse(
    JSON.parse(await readFile(f.manifest, 'utf8'))
  )
  delete manifest.configs[f.file].preferences
  await writeFile(f.manifest, JSON.stringify(manifest))
  await appendFile(f.owned, '\n[features]\nowned=true\n')
  await writeFile(f.source, 'model="second"\n')
  await expect(f.prepare()).rejects.toMatchObject({ code: 'native_cli_config_conflict' })
  await f.recover({ model: 'source' })
  await writeFile(f.source, 'model="third"\n')
  await f.prepare()
  expect(parse(await readFile(f.owned, 'utf8'))).toMatchObject({
    model: 'third',
    features: { owned: true }
  })
})

it('refuses source changes outside the supported preferences when owned contents changed', async () => {
  const f = await fixture()
  await writeFile(f.source, 'model="first"\n')
  await f.prepare()
  await appendFile(f.owned, '# owned comment\n')
  await writeFile(f.source, 'model="second"\n[features]\nnew_feature=true\n')
  const before = await Promise.all([readFile(f.owned), readFile(f.manifest)])
  await expect(f.prepare()).rejects.toMatchObject({ code: 'native_cli_config_conflict' })
  expect(await Promise.all([readFile(f.owned), readFile(f.manifest)])).toEqual(before)
})
