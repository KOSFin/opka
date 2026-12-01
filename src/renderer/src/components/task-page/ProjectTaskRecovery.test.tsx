// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import type { ProjectTaskEntry } from '../../../../shared/project-task-contract'
import type {
  ProjectTaskAttempt,
  ProjectTaskWorkflow
} from '../../../../shared/project-task-workflow'
import { ProjectTaskRecovery } from './ProjectTaskRecovery'
import { ProjectTaskAttempts } from './ProjectTaskAttempts'
import type { ProjectTaskClient } from './project-task-client'

const rpc = vi.hoisted(() => vi.fn())
vi.mock('./project-task-client', () => ({ projectTaskCall: rpc }))
vi.mock('@/runtime/runtime-rpc-client', () => ({ callRuntimeRpc: vi.fn() }))
afterEach(() => {
  cleanup()
  rpc.mockReset()
})
const task: ProjectTaskEntry = {
  schema: 1,
  id: 'task-11111111-1111-4111-8111-111111111111',
  title: 'Recovery',
  kind: 'implementation',
  parent: null,
  depends_on: [],
  repos: [],
  content: '',
  body: '',
  revision: 'a'.repeat(64),
  path: 'tasks/recovery/task.md',
  source: 'project'
}
const attempt: ProjectTaskAttempt = {
  id: '11111111-1111-4111-8111-111111111111',
  nativeTaskId: 'native',
  runId: 'run',
  revision: task.revision,
  createdAt: '',
  dispatchId: null,
  nativeStatus: 'ready',
  workerState: null,
  terminal: null,
  session: {
    address: 'orca_session_id:synthetic',
    checkpointPath: 'checkpoint.md',
    reportPath: null,
    blocker: null
  }
}
const client = { target: { kind: 'local' as const }, worktree: 'folder', executionHostId: 'local' }

it('requires a separate confirmation with Cancel focused before transferring unverifiable authority', async () => {
  const user = userEvent.setup()
  const refresh = vi.fn()
  rpc
    .mockResolvedValueOnce({
      attemptId: attempt.id,
      address: attempt.session?.address,
      status: 'unverifiable',
      released: false
    })
    .mockResolvedValueOnce({})
  render(<ProjectTaskRecovery client={client} task={task} attempt={attempt} refresh={refresh} />)
  await user.click(screen.getByRole('button', { name: 'Inspect task owner' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Exit has not been confirmed')
  await user.click(screen.getByRole('button', { name: 'Transfer task authority' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus())
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(rpc).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: 'Transfer task authority' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus())
  await user.keyboard('{Enter}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(rpc).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: 'Transfer task authority' }))
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  expect(rpc).toHaveBeenLastCalledWith(client, 'releaseSession', {
    id: task.id,
    revision: task.revision,
    attempt: attempt.id,
    mode: 'transfer',
    acknowledgeUnverifiable: true
  })
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
})

it('leaves old hosts read-only when inspection is unsupported', async () => {
  rpc.mockRejectedValue(new Error('Method not found: projectTask.inspectSession'))
  render(<ProjectTaskRecovery client={client} task={task} attempt={attempt} refresh={() => {}} />)
  await userEvent.click(screen.getByRole('button', { name: 'Inspect task owner' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Method not found')
  expect(screen.queryByRole('button', { name: 'Transfer task authority' })).toBeNull()
  expect(rpc).toHaveBeenCalledTimes(1)
})

it.each(['host', 'worktree', 'revision'] as const)(
  'closes the actual attempt confirmation when its %s target changes',
  async (change) => {
    const user = userEvent.setup()
    const workflow: ProjectTaskWorkflow = {
      taskId: task.id,
      phase: 'active',
      archived: false,
      approvedRevision: task.revision,
      revisionChanged: false,
      attempts: [attempt],
      events: [],
      exportError: null,
      recordedSequence: 0
    }
    rpc.mockResolvedValue({
      attemptId: attempt.id,
      address: 'old-chat',
      status: 'unverifiable',
      released: false
    })
    const view = render(
      <ProjectTaskAttempts client={client} task={task} workflow={workflow} refresh={() => {}} />
    )
    await user.click(screen.getByRole('button', { name: 'Inspect task owner' }))
    await user.click(await screen.findByRole('button', { name: 'Transfer task authority' }))
    await screen.findByRole('dialog')
    const changedClient: ProjectTaskClient =
      change === 'host'
        ? {
            ...client,
            target: { kind: 'environment', environmentId: 'other-host' },
            executionHostId: 'ssh:other'
          }
        : change === 'worktree'
          ? { ...client, worktree: 'other-folder' }
          : client
    view.rerender(
      <ProjectTaskAttempts
        client={changedClient}
        task={change === 'revision' ? { ...task, revision: 'b'.repeat(64) } : task}
        workflow={workflow}
        refresh={() => {}}
      />
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await user.keyboard('{Enter}')
    expect(rpc).toHaveBeenCalledTimes(1)
  }
)
