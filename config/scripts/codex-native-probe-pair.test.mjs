import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { NativeProbePair, readNativeProbePair } from './codex-native-probe-pair.mjs'
import { readNativeProbeInputs } from './codex-native-probe-configuration.mjs'
import { codexNativeProbeArguments } from './codex-native-probe-arguments.mjs'

const roots = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})
const digest = (text) => createHash('sha256').update(text).digest('hex')
const pair = () => ({
  schema: 1,
  target: `${process.platform}-${process.arch}`,
  cli: { version: '0.172.0', sha256: digest('synthetic cli bytes') },
  engine: { sha256: digest('synthetic engine bytes') },
  model: 'gpt-6.2-sol',
  providerId: 'openai'
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'codex-pair-unit-'))
  roots.push(root)
  const manifest = join(root, 'pair.json')
  const codex = join(root, 'codex')
  const engine = join(root, 'engine')
  await writeFile(manifest, JSON.stringify(pair()))
  await writeFile(codex, 'synthetic cli bytes')
  await writeFile(engine, 'synthetic engine bytes')
  return {
    manifest,
    codex,
    args: [
      '--codex',
      codex,
      '--engine',
      engine,
      '--output',
      join(root, 'report.json'),
      '--pty-module',
      join(root, 'pty'),
      '--builtin-openai',
      '--compatibility-pair',
      manifest
    ]
  }
}

test('candidate fixture binds both binaries without changing default qualification pins', async () => {
  const f = await fixture()
  expect((await readNativeProbeInputs(f.args)).compatibilityPair).toEqual(pair())
  await writeFile(f.codex, 'different cli bytes')
  await expect(readNativeProbeInputs(f.args)).rejects.toThrow('Wrong pinned probe binary')
  await expect(readNativeProbeInputs(f.args.slice(0, -2))).rejects.toThrow(
    'Wrong pinned probe binary'
  )
})

test('candidate metadata rejects aliases, unknown versions and qualification claims', () => {
  expect(() => NativeProbePair.parse({ ...pair(), model: 'gpt-6.2' })).toThrow()
  expect(() =>
    NativeProbePair.parse({ ...pair(), cli: { ...pair().cli, version: '0.173.0' } })
  ).toThrow()
  expect(() => NativeProbePair.parse({ ...pair(), productionQualified: true })).toThrow()
})

test('candidate manifests are bounded and specific to the execution host', async () => {
  const f = await fixture()
  await expect(readNativeProbePair('pair.json')).rejects.toThrow('absolute')
  await expect(readNativeProbePair(f.manifest, 'other-host')).rejects.toThrow(
    'another execution host'
  )
  await writeFile(f.manifest, ' '.repeat(4097))
  await expect(readNativeProbePair(f.manifest)).rejects.toThrow('unavailable')
})

test('missing and duplicate flags cannot resolve to another positional argument', async () => {
  const f = await fixture()
  await expect(readNativeProbeInputs(f.args.slice(2))).rejects.toThrow(
    'Missing native probe argument'
  )
  await expect(readNativeProbeInputs([...f.args, '--codex', f.codex])).rejects.toThrow('Duplicate')
  await expect(readNativeProbeInputs([...f.args.slice(0, -1), '--seekable'])).rejects.toThrow(
    'Missing'
  )
})

test('candidate catalogs and provider identity require their matching explicit inputs', async () => {
  const f = await fixture()
  await writeFile(
    f.manifest,
    JSON.stringify({
      ...pair(),
      catalog: { sha256: digest('synthetic catalog'), bytes: 17 }
    })
  )
  await expect(readNativeProbeInputs(f.args)).rejects.toThrow('explicit --catalog')
  await writeFile(f.manifest, JSON.stringify(pair()))
  await expect(
    readNativeProbeInputs(f.args.filter((arg) => arg !== '--builtin-openai'))
  ).rejects.toThrow('provider does not match')
})

test('exec tools scenario preserves the exact selected candidate model', () => {
  const args = codexNativeProbeArguments({
    execQuota: true,
    toolQuota: true,
    workspace: '/synthetic',
    model: 'gpt-6.2-sol'
  })
  expect(args[args.indexOf('-m') + 1]).toBe('gpt-6.2-sol')
  expect(args).toContain('--no-daemon')
})
