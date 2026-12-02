import type { RuntimeClientTarget } from '../../../../shared/runtime-client-target'
import type { ProjectTaskBoard } from '../../../../shared/project-task-board'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { TaskSnapshotCache } from './project-task-snapshot-cache'
import {
  getRuntimeEnvironmentRevision,
  onRuntimeEnvironmentRevisionsChanged,
  onRuntimeEnvironmentsRetired
} from '@/runtime/runtime-environment-revision'

const boards = new TaskSnapshotCache<ProjectTaskBoard>()
const pairingIdentities = new Map<string, number>()
let pairingGeneration = 0
const pairingIdentity = (environmentId: string) => {
  let identity = pairingIdentities.get(environmentId)
  if (!identity) {
    identity = ++pairingGeneration
    pairingIdentities.set(environmentId, identity)
  }
  return identity
}
const targetPrefix = (target: RuntimeClientTarget | null) =>
  `${JSON.stringify(target?.kind === 'environment' ? ['environment', target.environmentId] : [target?.kind ?? 'none'])}:`
export const projectTaskBoardKey = (
  target: RuntimeClientTarget | null,
  worktree: string,
  pairingRevision = target?.kind === 'environment'
    ? (getRuntimeEnvironmentRevision(target.environmentId) ?? null)
    : null
) =>
  `${targetPrefix(target)}${JSON.stringify([pairingRevision, target?.kind === 'environment' ? pairingIdentity(target.environmentId) : null, worktree])}`
export const subscribeProjectTaskPairing = (listener: () => void) => {
  const stopRetired = onRuntimeEnvironmentsRetired(listener)
  const stopChanged = onRuntimeEnvironmentRevisionsChanged(listener)
  return () => {
    stopRetired()
    stopChanged()
  }
}
export const captureProjectTaskReadIdentity = (target: RuntimeClientTarget) => ({
  pairingIdentity:
    target.kind === 'environment' ? pairingIdentity(target.environmentId) : undefined,
  pairingRevision:
    target.kind === 'environment' ? getRuntimeEnvironmentRevision(target.environmentId) : undefined
})
const currentReadIdentity = (
  target: RuntimeClientTarget,
  identity: ReturnType<typeof captureProjectTaskReadIdentity>
) =>
  target.kind !== 'environment' ||
  (getRuntimeEnvironmentRevision(target.environmentId) === identity.pairingRevision &&
    pairingIdentities.get(target.environmentId) === identity.pairingIdentity)
const clearRetiredBoards = (ids: readonly string[]) => {
  for (const id of ids) {
    pairingIdentities.delete(id)
  }
  const prefixes = ids.map((environmentId) => targetPrefix({ kind: 'environment', environmentId }))
  boards.invalidateMatching((key) => prefixes.some((prefix) => key.startsWith(prefix)))
}
onRuntimeEnvironmentsRetired(clearRetiredBoards)
onRuntimeEnvironmentRevisionsChanged(clearRetiredBoards)
export const cachedProjectTaskBoard = (
  target: RuntimeClientTarget,
  worktree: string,
  identity = captureProjectTaskReadIdentity(target)
) =>
  currentReadIdentity(target, identity)
    ? boards.peek(projectTaskBoardKey(target, worktree, identity.pairingRevision ?? null))
    : undefined
export const invalidateProjectTaskBoard = (target: RuntimeClientTarget, worktree: string) =>
  boards.invalidate(projectTaskBoardKey(target, worktree), { retainValue: true })

export type ProjectTaskClient = {
  target: RuntimeClientTarget
  worktree: string
  executionHostId: string
  identity?: ReturnType<typeof captureProjectTaskReadIdentity>
}
export const createProjectTaskClient = (
  target: RuntimeClientTarget,
  worktree: string,
  board: ProjectTaskBoard
): ProjectTaskClient => ({
  target,
  worktree,
  executionHostId: board.executionHostId,
  identity: captureProjectTaskReadIdentity(target)
})

export async function projectTaskCall<T>(
  client: ProjectTaskClient,
  operation: string,
  params: object = {}
): Promise<T> {
  const identity = client.identity
  const beforeSend = () => {
    if (
      client.target.kind === 'environment' &&
      (!identity || !currentReadIdentity(client.target, identity))
    ) {
      throw new Error('Host pairing changed; refresh the task view')
    }
  }
  beforeSend()
  const result = await callRuntimeRpc<T>(
    client.target,
    `projectTask.${operation}`,
    {
      ...params,
      worktree: client.worktree,
      expectedExecutionHostId: client.executionHostId
    },
    { expectedEnvironmentPairingRevision: identity?.pairingRevision, beforeSend }
  )
  beforeSend()
  return result
}

export async function readProjectTaskBoard(
  target: RuntimeClientTarget,
  worktree: string,
  identity = captureProjectTaskReadIdentity(target)
): Promise<ProjectTaskBoard> {
  if (!currentReadIdentity(target, identity)) {
    throw new Error('Host pairing changed; refresh the task view')
  }
  return boards.load(projectTaskBoardKey(target, worktree, identity.pairingRevision ?? null), () =>
    loadProjectTaskBoard(target, worktree, identity)
  )
}

async function loadProjectTaskBoard(
  target: RuntimeClientTarget,
  worktree: string,
  identity: ReturnType<typeof captureProjectTaskReadIdentity>
): Promise<ProjectTaskBoard> {
  const expectedEnvironmentPairingRevision = identity.pairingRevision
  const assertCurrent = () => {
    if (!currentReadIdentity(target, identity)) {
      throw new Error('Host pairing changed; refresh the task view')
    }
  }
  assertCurrent()
  const options = { expectedEnvironmentPairingRevision, beforeSend: assertCurrent }
  const first = await callRuntimeRpc<ProjectTaskBoard>(
    target,
    'projectTask.board',
    {
      worktree,
      offset: 0,
      limit: 100
    },
    options
  )
  assertCurrent()
  for (let offset = 100; offset < first.total; offset += 100) {
    const next = await callRuntimeRpc<ProjectTaskBoard>(
      target,
      'projectTask.board',
      {
        worktree,
        offset,
        limit: 100
      },
      options
    )
    assertCurrent()
    if (next.project.id !== first.project.id || next.executionHostId !== first.executionHostId) {
      throw new Error('Workspace changed during loading; refresh the task view')
    }
    first.tasks.push(...next.tasks)
  }
  return first
}
