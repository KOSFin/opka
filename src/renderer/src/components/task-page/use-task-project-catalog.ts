import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useAppStore } from '@/store'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import type { ProjectTaskCatalog } from '../../../../shared/project-task-catalog'
import { projectTaskError, taskProjectKey, type TaskProjectScope } from './project-task-projects'
import { TaskSnapshotCache } from './project-task-snapshot-cache'
import { projectTaskBoardKey, subscribeProjectTaskPairing } from './project-task-client'
import {
  onRuntimeEnvironmentRevisionsChanged,
  onRuntimeEnvironmentsRetired
} from '@/runtime/runtime-environment-revision'

const catalogs = new TaskSnapshotCache<TaskProjectScope[]>(1024 * 1024, 32)
const clearRetiredCatalogs = (ids: readonly string[]) =>
  catalogs.invalidateMatching((key) =>
    ids.some((id) => key.startsWith(`${JSON.stringify(['environment', id])}:`))
  )
onRuntimeEnvironmentsRetired(clearRetiredCatalogs)
onRuntimeEnvironmentRevisionsChanged(clearRetiredCatalogs)
const catalogSources = () =>
  [
    { label: 'This computer', target: { kind: 'local' } as const, pairingRevision: undefined },
    ...useAppStore.getState().runtimeEnvironments.map((entry) => ({
      label: entry.name,
      target: { kind: 'environment', environmentId: entry.id } as const,
      pairingRevision: entry.pairingRevision ?? entry.createdAt
    }))
  ].map((source) => ({
    ...source,
    key: projectTaskBoardKey(source.target, '', source.pairingRevision ?? null)
  }))
const retainedCatalogs = () => catalogSources().flatMap((source) => catalogs.peek(source.key) ?? [])

export function useTaskProjectCatalog() {
  const savedIdentity = useAppStore((state) =>
    JSON.stringify(
      state.runtimeEnvironments
        .map((entry) => [entry.id, entry.pairingRevision ?? entry.createdAt])
        .sort()
    )
  )
  const pairingKeys = useSyncExternalStore(subscribeProjectTaskPairing, () =>
    JSON.stringify(
      useAppStore
        .getState()
        .runtimeEnvironments.map((entry) =>
          projectTaskBoardKey(
            { kind: 'environment', environmentId: entry.id },
            '',
            entry.pairingRevision ?? entry.createdAt
          )
        )
        .sort()
    )
  )
  const key = JSON.stringify([savedIdentity, pairingKeys])
  const sourceRevision = useAppStore((state) =>
    JSON.stringify(
      state.runtimeEnvironments
        .map((entry) => {
          const contact = state.runtimeStatusByEnvironmentId.get(entry.id)
          return [
            entry.id,
            entry.name,
            entry.pairingRevision ?? entry.createdAt,
            entry.preferredEndpointId,
            contact?.status?.runtimeId,
            contact?.connectionGeneration,
            contact?.hostContactEpoch
          ]
        })
        .sort()
    )
  )
  const rootRevision = useAppStore((state) =>
    JSON.stringify([
      state.folderWorkspaces
        .map((folder) => [folder.id, folder.folderPath, folder.isArchived, folder.executionHostId])
        .sort(),
      state.repos
        .map((repo) => [repo.id, repo.path, repo.executionHostId, repo.projectGroupId])
        .sort(),
      state.projectGroups.map((group) => [group.id, group.name, group.executionHostId]).sort()
    ])
  )
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => {
    setRevision((value) => value + 1)
  }, [])
  const [projects, setProjects] = useState<TaskProjectScope[]>([])
  const [errors, setErrors] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [loadedKey, setLoadedKey] = useState('')
  useEffect(() => {
    let cancelled = false
    const sources = catalogSources()
    setLoading(true)
    const next: TaskProjectScope[] = [],
      failures: string[] = []
    const settled = new Set<string>()
    const failed = new Set<string>()
    const publish = () => {
      if (cancelled) {
        return
      }
      const sorted = [...next].sort(
        (a, b) => a.name.localeCompare(b.name) || a.hostLabel.localeCompare(b.hostLabel)
      )
      const retained = sources.flatMap((source) => catalogs.peek(source.key) ?? [])
      const scopes = [
        ...sorted,
        ...retained.filter(
          (old) =>
            !sorted.some((entry) => entry.key === old.key) &&
            (!settled.has(JSON.stringify(old.target)) || failed.has(JSON.stringify(old.target)))
        )
      ]
      setProjects(scopes)
      setLoadedKey(key)
      setErrors([...failures])
      return scopes
    }
    const load = async ({
      target,
      label,
      pairingRevision,
      key: sourceKey
    }: (typeof sources)[number]) => {
      try {
        const assertCurrent = () => {
          if (target.kind !== 'environment') {
            return
          }
          const current = useAppStore
            .getState()
            .runtimeEnvironments.find((entry) => entry.id === target.environmentId)
          if (!current || (current.pairingRevision ?? current.createdAt) !== pairingRevision) {
            throw new Error('Host pairing changed; refresh the task view')
          }
        }
        assertCurrent()
        const catalog = await callRuntimeRpc<ProjectTaskCatalog>(
          target,
          'projectTask.catalog',
          undefined,
          {
            timeoutMs: 12000,
            expectedEnvironmentPairingRevision: pairingRevision,
            beforeSend: assertCurrent
          }
        )
        assertCurrent()
        if (cancelled) {
          return
        }
        if (catalog.truncated) {
          failed.add(JSON.stringify(target))
          failures.push(`${label}: project limit reached. Not all projects are shown.`)
        }
        const scopes = catalog.projects.map((project) => ({
          ...project,
          target,
          hostLabel: label,
          key: taskProjectKey(target, project.root)
        }))
        next.push(...scopes)
        const retained = catalog.truncated
          ? (catalogs.peek(sourceKey) ?? []).filter(
              (old) => !scopes.some((scope) => scope.key === old.key)
            )
          : []
        await catalogs.load(sourceKey, async () => [...scopes, ...retained])
      } catch (error) {
        failed.add(JSON.stringify(target))
        failures.push(`${label}: ${projectTaskError(error)}`)
      }
      settled.add(JSON.stringify(target))
      publish()
    }
    void (async () => {
      for (let i = 0; i < sources.length; i += 2) {
        if (cancelled) {
          return
        }
        await Promise.all(sources.slice(i, i + 2).map(load))
      }
      if (!cancelled) {
        publish()
        if (!cancelled) {
          setLoading(false)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [sourceRevision, rootRevision, revision, key])
  return {
    projects: loadedKey === key ? projects : retainedCatalogs(),
    errors,
    loading,
    refresh,
    revision
  }
}
