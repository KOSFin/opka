import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile
} from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { prepareCodexNativeHome } from './codex-native-home'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
  'preserves the old manifest, owned edits and adopted history through 0.172 and rollback',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'native-version-home-')))
    roots.push(root)
    const sourceHome = join(root, 'source')
    const homeDirectory = join(root, 'owned')
    const sessions = join(sourceHome, 'sessions', '2026', '11', '05')
    await mkdir(sessions, { recursive: true, mode: 0o700 })
    await writeFile(join(sourceHome, 'config.toml'), 'model="gpt-6.1-sol"\n', { mode: 0o600 })
    await writeFile(join(sourceHome, 'work.config.toml'), 'model="gpt-6.2-sol"\n', { mode: 0o600 })
    const id = '10000000-0000-4000-8000-000000000001'
    const transcriptPath = join(sessions, `rollout-2026-11-05T00-00-00-${id}.jsonl`)
    const original = `${JSON.stringify({ type: 'session_meta', payload: { id, model_provider: 'openai' } })}\n`
    await writeFile(transcriptPath, original, { mode: 0o600 })
    const options = {
      storageRoot: root,
      homeDirectory,
      sourceHome,
      assertExclusive: () => {},
      adopt: { sourceHome, transcriptPath }
    }
    const initial = await prepareCodexNativeHome({
      ...options,
      context: { nativeVersion: '0.166.0', profile: 'work' }
    })
    if (!initial.adopted) {
      throw new Error('Missing adopted history')
    }
    const owned = initial.adopted.transcriptPath
    await appendFile(owned, '{"type":"event_msg","payload":{"type":"task_complete"}}\n')
    await appendFile(join(homeDirectory, 'config.toml'), '\n[features]\nuser_choice=true\n')
    const manifestPath = join(homeDirectory, '.opka-native-home.json')
    const manifest = await readFile(manifestPath, 'utf8')
    const inode = (await lstat(manifestPath)).ino
    const history = await readFile(owned, 'utf8')
    const preferences = await readFile(join(homeDirectory, 'config.toml'), 'utf8')
    for (const nativeVersion of ['0.172.0', '0.166.0'] as const) {
      const prepared = await prepareCodexNativeHome({
        ...options,
        context: { nativeVersion, profile: 'work' }
      })
      expect(prepared.adopted?.transcriptPath).toBe(owned)
      expect(await readFile(owned, 'utf8')).toBe(history)
      expect(await readFile(join(homeDirectory, 'config.toml'), 'utf8')).toBe(preferences)
      expect(await readFile(manifestPath, 'utf8')).toBe(manifest)
      expect((await lstat(manifestPath)).ino).toBe(inode)
    }
    expect(await readFile(transcriptPath, 'utf8')).toBe(original)
    expect(await readFile(join(homeDirectory, 'work.config.toml'), 'utf8')).toContain('gpt-6.2-sol')
    expect(JSON.parse(manifest).nativeVersion).toBe('0.166.0')
  }
)
