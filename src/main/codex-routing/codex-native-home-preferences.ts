import { parse, stringify } from 'smol-toml'
import { upsertTopLevelSettingsInContent } from '../codex/codex-config-settings-upsert'
import { removePromotedSettingsFromContent } from '../codex/codex-config-settings-removal'
import { scanStructuredSettingLines } from '../codex/config-toml-promoted-setting-values'
import { nativeHomeDigest } from './codex-native-home-inputs'
import type { CodexNativeHomeManifest } from './codex-native-home-manifest'
import type { NativeHomeConfig } from './codex-native-home-config'
import type { NativeUserFile } from '../cli/native-cli-user-installation-files'
import { NativeCliControlError } from '../../shared/native-cli-control-error'

const keys = ['model', 'model_reasoning_effort', 'service_tier'] as const
type Preferences = NonNullable<CodexNativeHomeManifest['configs'][string]['preferences']>
type ConfigState = CodexNativeHomeManifest['configs'][string]

export function planNativeHomeConfigUpdate(
  file: NativeHomeConfig,
  current: NativeUserFile | null,
  baseline?: ConfigState
): { state: ConfigState; contents: string | null } {
  if (baseline && baseline.sourceHash === file.sourceHash) {
    if (!current) {
      throw new Error('Owned native Codex preferences are unavailable; files were preserved.')
    }
    return {
      state:
        !baseline.preferences && current.sha256 === baseline.publishedHash
          ? { ...baseline, preferences: snapshotNativePreferences(file.contents) }
          : baseline,
      contents: null
    }
  }
  const reconciled =
    current && baseline?.preferences
      ? reconcileNativePreferences(
          file.contents,
          current.bytes.toString('utf8'),
          baseline.preferences
        )
      : null
  const pinned =
    baseline?.preferences &&
    Object.values(baseline.preferences.values).some((value) => value.published === null)
  if (
    current &&
    !reconciled &&
    (!baseline || current.sha256 !== baseline.publishedHash || pinned)
  ) {
    throw new NativeCliControlError('config_conflict')
  }
  const contents = reconciled?.contents ?? file.contents
  return {
    contents,
    state: {
      sourceHash: file.sourceHash,
      publishedHash:
        reconciled && current?.sha256 !== baseline?.publishedHash
          ? (baseline?.publishedHash ?? nativeHomeDigest(contents))
          : nativeHomeDigest(contents),
      preferences: reconciled?.preferences ?? snapshotNativePreferences(file.contents)
    }
  }
}

function valueHash(value: unknown): string {
  return nativeHomeDigest(JSON.stringify(value ?? null))
}

/** Hashes record publication ancestry without copying configuration or credentials into metadata. */
export function snapshotNativePreferences(content: string): Preferences {
  const config = parse(content)
  const entry = (key: (typeof keys)[number]) => ({
    source: valueHash(config[key]),
    published: valueHash(config[key])
  })
  const values = {
    model: entry('model'),
    model_reasoning_effort: entry('model_reasoning_effort'),
    service_tier: entry('service_tier')
  }
  for (const key of keys) {
    delete config[key]
  }
  return { remainderHash: nativeHomeDigest(stringify(config)), values }
}

/** Only source preference changes with proven ancestry can cross an edited owned file. */
export function reconcileNativePreferences(
  source: string,
  owned: string,
  baseline: Preferences
): { contents: string; preferences: Preferences } | null {
  const next = snapshotNativePreferences(source)
  if (next.remainderHash !== baseline.remainderHash) {
    return null
  }
  const sourceValues = parse(source)
  const ownedValues = parse(owned)
  const updates = new Map<string, string>()
  const removals = new Set<string>()
  const multiline = new Set(
    scanStructuredSettingLines(owned.split('\n'))
      .filter((entry) => entry.multiline)
      .map((entry) => entry.structuredKey)
  )
  for (const key of keys) {
    const prior = baseline.values[key]
    const current = valueHash(ownedValues[key])
    next.values[key].published = prior.published
    if (next.values[key].source === prior.source || prior.published === null) {
      continue
    }
    if (current !== prior.published && current !== next.values[key].source) {
      throw new NativeCliControlError('config_conflict')
    }
    const value = sourceValues[key]
    if (value !== undefined && typeof value !== 'string') {
      throw new NativeCliControlError('config_conflict')
    }
    if (current !== next.values[key].source) {
      if (value === undefined) {
        removals.add(key)
      } else {
        updates.set(key, JSON.stringify(value))
        if (multiline.has(key)) {
          removals.add(key)
        }
      }
    }
    next.values[key].published = next.values[key].source
  }
  const contents =
    removals.size || updates.size
      ? upsertTopLevelSettingsInContent(removePromotedSettingsFromContent(owned, removals), updates)
      : owned
  parse(contents)
  return { contents, preferences: next }
}

/** An explicit owned choice stays owned even when the source changes again. */
export function recoverNativePreferences(
  source: string,
  choices: Partial<Record<(typeof keys)[number], 'source' | 'owned'>>,
  baseline?: Preferences
): Preferences {
  const next = snapshotNativePreferences(source)
  for (const key of keys) {
    if (choices[key] === 'owned') {
      next.values[key].published = null
    } else if (!choices[key] && baseline) {
      next.values[key].published = baseline.values[key].published
    }
  }
  return next
}
