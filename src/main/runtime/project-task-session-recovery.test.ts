import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OrchestrationDb } from './orchestration/db'
import { TaskWorkspace } from '../project-tasks/task-workspace'
import { TaskWorkflowStore } from '../project-tasks/task-workflow-store'
import { projectTaskTemplate } from '../../shared/project-task-template'
import { projectTaskWorkflow } from '../project-tasks/task-workflow-view'
import { closeProjectTaskActivity } from '../project-tasks/task-activity'
import { closeProjectTaskWorkspaces } from './project-task-workspaces'
import { RpcDispatcher } from './rpc/dispatcher'
import { PROJECT_TASK_SESSION_METHODS } from './rpc/methods/project-task-session'
import {
  createSessionCallerHarness,
  orchestrationRequest,
  SESSION_X,
  SESSION_Y,
  type SessionCallerHarness
} from './rpc/orchestration-session-caller-test-fixture'

const hostRef = vi.hoisted((): { current: unknown } => ({ current: null }))
vi.mock('../native-chat/agent-session-wire/structured-agent-session-registry', () => ({
  getStructuredAgentSessionHost: () => hostRef.current
}))
vi.mock('../project-tasks/task-project-roots', () => ({
  resolveRegisteredTaskRoot: async (_runtime: unknown, path: string) => path
}))
vi.mock('./file-watcher-host', () => ({
  watchFileExplorerInWatcherProcess: async () => async () => {}
}))
let h: SessionCallerHarness
let root: string
let workspace: TaskWorkspace
let task: Awaited<ReturnType<TaskWorkspace['show']>>
let projectId: string
let dispatcher: RpcDispatcher
let db: OrchestrationDb
let store: TaskWorkflowStore
const operator = { caller: { kind: 'desktop' as const } }
const base = () => ({
  worktree: `path:${root}`,
  id: task.id,
  revision: task.revision,
  expectedExecutionHostId: 'local'
})
const request = (method: string, params: object) => ({
  id: 'recovery-fixture',
  authToken: 'test',
  method,
  params
})
const release = (attempt: string, mode: 'exited' | 'transfer' = 'exited') =>
  dispatcher.dispatch(request('projectTask.releaseSession', { ...base(), attempt, mode }), operator)
async function claim(sessionId = SESSION_X) {
  const reply = await dispatcher.dispatch(
    orchestrationRequest('projectTask.claim', base(), { sessionId })
  )
  if (!reply.ok) {
    throw new Error(reply.error.message)
  }
  const result = reply.result
  if (
    !result ||
    typeof result !== 'object' ||
    !('attempt' in result) ||
    !result.attempt ||
    typeof result.attempt !== 'object' ||
    !('id' in result.attempt) ||
    typeof result.attempt.id !== 'string'
  ) {
    throw new Error('Missing attempt')
  }
  return result.attempt.id
}
function exited() {
  const record = h.records.get(SESSION_X)
  if (!record) {
    throw new Error('Missing fixture owner')
  }
  record.lease = {
    ...record.lease,
    unreconciled: false,
    claimStatus: 'released',
    ownerProcess: null,
    reservedSpawnToken: null,
    handoffStage: null,
    deathEvidence: {
      kind: 'exit-observed',
      detail: 'Synthetic certified exit',
      observedAt: Date.now(),
      ownerFence: record.lease.runtimeFence
    }
  }
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'opka-task-recovery-'))
  h = createSessionCallerHarness(hostRef)
  db = new OrchestrationDb(join(root, 'runtime.db'))
  h.runtime.setOrchestrationDb(db)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this fixture only reads the local file target path.
  const target = { executionHostId: 'local', worktree: { path: root } } as Awaited<
    ReturnType<typeof h.runtime.resolveRuntimeFileTarget>
  >
  vi.spyOn(h.runtime, 'resolveRuntimeFileTarget').mockResolvedValue(target)
  workspace = new TaskWorkspace(root)
  projectId = (await workspace.initialize()).id
  task = await workspace.create(
    'project',
    'example',
    projectTaskTemplate({
      id: 'task-11111111-1111-4111-8111-111111111111',
      title: 'Recovery fixture'
    })
  )
  store = new TaskWorkflowStore(db)
  store.register(projectId, root, task)
  store.approve(projectId, task)
  dispatcher = new RpcDispatcher({ runtime: h.runtime, methods: PROJECT_TASK_SESSION_METHODS })
})
afterEach(async () => {
  await workspace.close()
  await closeProjectTaskWorkspaces(h.runtime)
  closeProjectTaskActivity(db.db)
  db.close()
  h.close()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

it('reopens an old attempt, releases through operator RPC, then a new chat reports and reaches Done with history', async () => {
  const old = await claim()
  expect(
    (
      await dispatcher.dispatch(
        orchestrationRequest(
          'projectTask.progress',
          {
            ...base(),
            attempt: old,
            checkpoint: 'Saved before restart',
            blocker: 'Old owner needs recovery'
          },
          { sessionId: SESSION_X }
        )
      )
    ).ok
  ).toBe(true)
  closeProjectTaskActivity(db.db)
  db.close()
  db = new OrchestrationDb(join(root, 'runtime.db'))
  h.runtime.setOrchestrationDb(db)
  store = new TaskWorkflowStore(db)
  expect(() => store.approve(projectId, task)).toThrow(/Settle the active attempt/)
  expect(() => store.decide(projectId, task, 'accept', 'Premature')).toThrow(/settled attempt/)
  exited()
  expect((await release(old)).ok).toBe(true)
  expect(store.item(projectId, task.id)).toMatchObject({
    phase: 'ready',
    approved_revision: task.revision
  })
  const next = await claim(SESSION_Y)
  expect(next).not.toBe(old)
  const before = projectTaskWorkflow(store, projectId, task).recordedSequence
  expect((await release(old)).ok).toBe(true)
  expect(projectTaskWorkflow(store, projectId, task).recordedSequence).toBe(before)
  expect(store.item(projectId, task.id).phase).toBe('active')
  expect(
    (
      await dispatcher.dispatch(
        orchestrationRequest(
          'projectTask.complete',
          {
            ...base(),
            attempt: next,
            checkpoint: 'New chat finished',
            report: 'Saved synthetic verified result'
          },
          { sessionId: SESSION_Y }
        )
      )
    ).ok
  ).toBe(true)
  expect(store.item(projectId, task.id).phase).toBe('review')
  store.decide(projectId, task, 'accept', 'Reviewed saved result')
  const workflow = projectTaskWorkflow(store, projectId, task)
  expect(workflow.phase).toBe('done')
  expect(workflow.attempts).toHaveLength(2)
  expect(workflow.attempts[1].session).toMatchObject({
    released: true,
    checkpointPath: `docs/work/tasks/example/reports/${old}-checkpoint.md`,
    blocker: 'Old owner needs recovery'
  })
  expect(
    await readFile(join(root, `docs/work/tasks/example/reports/${old}-checkpoint.md`), 'utf8')
  ).toContain('Saved before restart')
  expect(workflow.events.some((event) => event.kind === 'attempt.released')).toBe(true)
  expect(
    await readFile(join(root, `docs/work/tasks/example/reports/${next}.md`), 'utf8')
  ).toContain('Saved synthetic verified result')
})

it('requires explicit operator transfer for a live owner and fences all old writes', async () => {
  const old = await claim()
  expect((await release(old)).ok).toBe(false)
  expect(
    (
      await dispatcher.dispatch(
        request('projectTask.releaseSession', { ...base(), attempt: old, mode: 'transfer' })
      )
    ).ok
  ).toBe(false)
  expect((await release(old, 'transfer')).ok).toBe(true)
  await claim(SESSION_Y)
  expect(
    (
      await dispatcher.dispatch(
        orchestrationRequest(
          'projectTask.progress',
          {
            ...base(),
            attempt: old,
            checkpoint: 'Must not write'
          },
          { sessionId: SESSION_X }
        )
      )
    ).ok
  ).toBe(false)
  expect(store.item(projectId, task.id).phase).toBe('active')
  expect(h.records.has(SESSION_X)).toBe(true)
})

it.each(['missing', 'unreconciled', 'remote', 'unproven'] as const)(
  'never treats %s owner evidence as exit or authorizes transfer',
  async (kind) => {
    const old = await claim()
    const record = h.records.get(SESSION_X)
    if (!record) {
      throw new Error('Missing owner')
    }
    if (kind === 'missing') {
      h.records.delete(SESSION_X)
    }
    if (kind === 'unreconciled') {
      record.lease.unreconciled = true
    }
    if (kind === 'remote') {
      record.location.executionHostId = 'ssh:unreachable'
    }
    if (kind === 'unproven') {
      record.lease.claimStatus = 'released'
      record.lease.ownerProcess = null
      record.lease.deathEvidence = null
    }
    const inspection = await dispatcher.dispatch(
      request('projectTask.inspectSession', { ...base(), attempt: old }),
      operator
    )
    expect(inspection).toMatchObject({ ok: true, result: { status: 'unverifiable' } })
    expect((await release(old)).ok).toBe(false)
    expect((await release(old, 'transfer')).ok).toBe(false)
    expect(store.active(projectId, task.id)).toBe(true)
  }
)

it('serializes repeated releases and competing claims while preserving the original approval', async () => {
  const old = await claim()
  exited()
  const results = await Promise.all([release(old), release(old)])
  expect(results.every((result) => result.ok)).toBe(true)
  expect(
    db.db
      .prepare('SELECT COUNT(*) AS n FROM project_task_events WHERE event_key=?')
      .get(`release:${old}`)?.n
  ).toBe(1)
  const claims = await Promise.allSettled([claim(SESSION_X), claim(SESSION_Y)])
  // The certified exited caller is denied by the normal identity resolver.
  expect(claims.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  expect(store.item(projectId, task.id).phase).toBe('active')
})

it('preserves the prior approval and requires the edited revision to be approved after recovery', async () => {
  const old = await claim()
  task = await workspace.update(task.id, task.revision, `${task.content}\nChanged plan\n`)
  exited()
  expect((await release(old)).ok).toBe(true)
  expect(store.item(projectId, task.id)).toMatchObject({
    phase: 'draft',
    approved_revision: expect.not.stringMatching(task.revision)
  })
  await expect(claim(SESSION_Y)).rejects.toThrow(/Approve/)
})

it('allows explicitly acknowledged operator transfer of uncertain legacy authority without claiming exit', async () => {
  const old = await claim()
  h.records.delete(SESSION_X)
  expect((await release(old, 'transfer')).ok).toBe(false)
  const response = await dispatcher.dispatch(
    request('projectTask.releaseSession', {
      ...base(),
      attempt: old,
      mode: 'transfer',
      acknowledgeUnverifiable: true
    }),
    operator
  )
  expect(response.ok).toBe(true)
  await claim(SESSION_Y)
  expect(
    projectTaskWorkflow(store, projectId, task).events.find(
      (event) => event.kind === 'attempt.released'
    )?.detail
  ).toContain('unverifiable')
})

it('rejects stale revision, wrong host and a result already submitted without deleting its report', async () => {
  const old = await claim()
  for (const change of [{ revision: 'f'.repeat(64) }, { expectedExecutionHostId: 'ssh:foreign' }]) {
    expect(
      (
        await dispatcher.dispatch(
          request('projectTask.releaseSession', {
            ...base(),
            ...change,
            attempt: old,
            mode: 'transfer'
          }),
          operator
        )
      ).ok
    ).toBe(false)
  }
  expect(
    (
      await dispatcher.dispatch(
        orchestrationRequest(
          'projectTask.complete',
          {
            ...base(),
            attempt: old,
            checkpoint: 'Saved',
            report: 'Review me'
          },
          { sessionId: SESSION_X }
        )
      )
    ).ok
  ).toBe(true)
  expect((await release(old, 'transfer')).ok).toBe(false)
  expect(store.item(projectId, task.id).phase).toBe('review')
  expect(await readFile(join(root, `docs/work/tasks/example/reports/${old}.md`), 'utf8')).toContain(
    'Review me'
  )
  db.db.prepare('UPDATE project_task_items SET approved_revision=NULL').run()
  expect(() => store.decide(projectId, task, 'accept', 'Missing approval')).toThrow(
    /Current plan approval/
  )
})

it('races two verified live chats after explicit transfer and keeps the released attempt fenced for both writes', async () => {
  const old = await claim()
  expect((await release(old, 'transfer')).ok).toBe(true)
  const claims = await Promise.allSettled([claim(SESSION_X), claim(SESSION_Y)])
  expect(claims.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  expect(claims.filter((result) => result.status === 'rejected')).toHaveLength(1)
  expect(db.db.prepare('SELECT COUNT(*) AS n FROM project_task_attempts').get()?.n).toBe(2)
  for (const method of ['projectTask.progress', 'projectTask.complete']) {
    const response = await dispatcher.dispatch(
      orchestrationRequest(
        method,
        {
          ...base(),
          attempt: old,
          checkpoint: 'Old owner must not write',
          ...(method === 'projectTask.complete' ? { report: 'Old owner must not submit' } : {})
        },
        { sessionId: SESSION_X }
      )
    )
    expect(response.ok).toBe(false)
  }
  expect(store.item(projectId, task.id).phase).toBe('active')
})
