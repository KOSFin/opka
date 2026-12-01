import { afterEach, expect, it, vi } from 'vitest'
import { TaskWorkflowStore } from '../project-tasks/task-workflow-store'
import { parseProjectTask } from '../project-tasks/task-document'
import { projectTaskTemplate } from '../../shared/project-task-template'
import { claimTaskSession } from '../project-tasks/task-session-attempt'
import { taskSessionOwnerVerdict, captureTaskTerminalOwner } from './project-task-session-owner'
import {
  createSessionCallerHarness,
  type SessionCallerHarness
} from './rpc/orchestration-session-caller-test-fixture'
const hostRef = vi.hoisted((): { current: unknown } => ({ current: null }))
vi.mock('../native-chat/agent-session-wire/structured-agent-session-registry', () => ({
  getStructuredAgentSessionHost: () => hostRef.current
}))
let h: SessionCallerHarness | undefined

afterEach(() => {
  h?.close()
  vi.restoreAllMocks()
})
function fixture() {
  h = createSessionCallerHarness(hostRef)
  const runtime = h.runtime
  const store = new TaskWorkflowStore(h.db)
  const task = {
    ...parseProjectTask(
      projectTaskTemplate({
        id: 'task-11111111-1111-4111-8111-111111111111',
        title: 'Terminal identity'
      })
    ),
    path: 'tasks/one/task.md',
    source: 'project'
  }
  store.register('project', '/synthetic', task)
  store.approve('project', task)
  const attempt = claimTaskSession(
    store,
    'project',
    task,
    'run_legacy_local',
    'terminal-owner',
    [],
    'term_old'
  )
  const authority = {
    runtimeId: 'runtime',
    terminalHandle: 'term_old',
    ptyId: 'pty-one',
    worktreeId: 'folder',
    processIncarnation: 'pty-one:old',
    paneKey: 'pane',
    launchTokenHash: null,
    hostScope: { kind: 'local', hostId: 'local' } as const
  }
  vi.spyOn(runtime, 'getOrchestrationDispatchAuthority').mockReturnValue(authority)
  vi.spyOn(runtime, 'getTerminalProcessIncarnation').mockReturnValue(authority.processIncarnation)
  const liveness = vi.spyOn(runtime, 'getPtyLivenessVerdict').mockReturnValue({ status: 'exited' })
  return { runtime, store, attempt, authority, liveness }
}
it('requires saved terminal incarnation even for an exited PTY and does not infer death after restart', () => {
  const { runtime, store, attempt, liveness } = fixture()
  expect(taskSessionOwnerVerdict(runtime, store, attempt)).toBe('unverifiable')
  captureTaskTerminalOwner(runtime, store, attempt.id, 'term_old')
  expect(taskSessionOwnerVerdict(runtime, store, attempt)).toBe('exited')
  vi.mocked(runtime.getTerminalProcessIncarnation).mockReturnValue('pty-one:replacement')
  expect(taskSessionOwnerVerdict(runtime, store, attempt)).toBe('unverifiable')
  vi.mocked(runtime.getTerminalProcessIncarnation).mockReturnValue('pty-one:old')
  liveness.mockReturnValue(null)
  expect(taskSessionOwnerVerdict(runtime, store, attempt)).toBe('unverifiable')
  liveness.mockReturnValue({ status: 'unverifiable', reason: 'Connection lost' })
  expect(taskSessionOwnerVerdict(runtime, store, attempt)).toBe('unverifiable')
})
it('does not replace saved proof on a repeated capture or accept a replacement incarnation', () => {
  const { runtime, store, attempt, authority, liveness } = fixture()
  captureTaskTerminalOwner(runtime, store, attempt.id, 'term_old')
  vi.mocked(runtime.getOrchestrationDispatchAuthority).mockReturnValue({
    ...authority,
    processIncarnation: 'pty-one:replacement'
  })
  captureTaskTerminalOwner(runtime, store, attempt.id, 'term_old')
  liveness.mockReturnValue({ status: 'live', ptyIds: ['pty-one'] })
  expect(taskSessionOwnerVerdict(runtime, store, attempt)).toBe('unverifiable')
})

it.each(['{invalid', '{}'])(
  'keeps malformed persisted owner evidence unverifiable: %s',
  (identity) => {
    const { runtime, store, attempt } = fixture()
    store.native.db
      .prepare('INSERT INTO project_task_session_owners(attempt_id,identity_json) VALUES (?,?)')
      .run(attempt.id, identity)
    expect(taskSessionOwnerVerdict(runtime, store, attempt)).toBe('unverifiable')
  }
)
