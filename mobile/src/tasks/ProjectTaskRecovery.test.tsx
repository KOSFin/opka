import { createElement } from 'react'
import { act, create } from 'react-test-renderer'
import { Pressable, Text } from 'react-native'
import { PickerModal } from '../components/PickerModal'
import type { RpcResponse } from '../transport/types'
import { expect, it, vi } from 'vitest'
import { FakeSession } from '../transport/mobile-endpoint-supervisor-test-fakes'
import type { MobileProjectTask } from './project-task-rpc'
vi.mock('react-native', () => ({ View: 'View', Text: 'Text', Pressable: 'Pressable' }))
vi.mock('./project-task-editor-styles', () => ({ editorStyles: {} }))
vi.mock('../components/PickerModal', () => ({ PickerModal: 'PickerModal' }))
import { ProjectTaskRecovery } from './ProjectTaskRecovery'
const task: MobileProjectTask = {
  id: 'task-1',
  title: 'Recovery',
  revision: 'a'.repeat(64),
  path: 'tasks/one/task.md',
  workflow: { phase: 'active', archived: false, revisionChanged: false, attempts: [], events: [] }
}
function fixture() {
  let generation = 0
  const client = Object.assign(new FakeSession('connected'), { getGeneration: () => generation })
  client.sendRequest.mockImplementation(async (method) => ({
    id: 'fixture',
    ok: true,
    result:
      method === 'projectTask.inspectSession'
        ? { attemptId: 'old-attempt', address: 'old-chat', status: 'unverifiable', released: false }
        : {},
    _meta: { runtimeId: 'runtime' }
  }))
  const props = {
    client,
    connected: true,
    worktree: 'folder',
    executionHostId: 'local',
    task,
    attemptId: 'old-attempt',
    onDone: vi.fn()
  }
  return {
    client,
    props,
    changeGeneration: () => {
      generation += 1
    }
  }
}
it('requires inspection and explicit confirmation for uncertain authority and sends the exact task target', async () => {
  const { client, props } = fixture()
  let tree!: ReturnType<typeof create>
  await act(async () => {
    tree = create(createElement(ProjectTaskRecovery, props))
  })
  await act(async () => tree.root.findAllByType(Pressable)[0].props.onPress())
  expect(client.sendRequest).toHaveBeenCalledTimes(1)
  await act(async () => tree.root.findAllByType(Pressable)[1].props.onPress())
  const picker = tree.root.findByType(PickerModal).props
  expect(picker.selected).toBe('cancel')
  expect(picker.subtitle).toContain('unverifiable')
  await act(async () => picker.onSelect('cancel'))
  expect(client.sendRequest).toHaveBeenCalledTimes(1)
  await act(async () => picker.onSelect('transfer'))
  expect(client.sendRequest).toHaveBeenLastCalledWith('projectTask.releaseSession', {
    worktree: 'folder',
    expectedExecutionHostId: 'local',
    id: task.id,
    revision: task.revision,
    attempt: 'old-attempt',
    mode: 'transfer',
    acknowledgeUnverifiable: true
  })
  expect(props.onDone).toHaveBeenCalledOnce()
  await act(async () => tree.unmount())
})
it.each(['generation', 'host', 'worktree', 'revision'] as const)(
  'refuses a stale confirmation after a %s change',
  async (change) => {
    const { client, props, changeGeneration } = fixture()
    let tree!: ReturnType<typeof create>
    await act(async () => {
      tree = create(createElement(ProjectTaskRecovery, props))
    })
    await act(async () => tree.root.findAllByType(Pressable)[0].props.onPress())
    await act(async () => tree.root.findAllByType(Pressable)[1].props.onPress())
    const picker = tree.root.findByType(PickerModal).props
    if (change === 'generation') {
      changeGeneration()
    }
    const next = {
      ...props,
      ...(change === 'host' ? { executionHostId: 'ssh:other' } : {}),
      ...(change === 'worktree' ? { worktree: 'other-folder' } : {}),
      ...(change === 'revision' ? { task: { ...task, revision: 'b'.repeat(64) } } : {})
    }
    await act(async () => tree.update(createElement(ProjectTaskRecovery, next)))
    await act(async () => picker.onSelect('transfer'))
    expect(client.sendRequest).toHaveBeenCalledTimes(1)
    expect(props.onDone).not.toHaveBeenCalled()
    await act(async () => tree.unmount())
  }
)
it('shows unsupported old host replies without attempting a mutation', async () => {
  const { client, props } = fixture()
  client.sendRequest.mockResolvedValue({
    id: 'old-host',
    ok: false,
    error: { code: 'method_not_found', message: 'Update the owning host to recover task authority' }
  })
  let tree!: ReturnType<typeof create>
  await act(async () => {
    tree = create(createElement(ProjectTaskRecovery, props))
  })
  await act(async () => tree.root.findAllByType(Pressable)[0].props.onPress())
  expect(tree.root.findAllByType(Pressable)).toHaveLength(1)
  expect(
    tree.root
      .findAllByType(Text)
      .some((node) => node.children.join('').includes('Update the owning host'))
  ).toBe(true)
  expect(client.sendRequest).toHaveBeenCalledTimes(1)
  await act(async () => tree.unmount())
})

it('re-enables inspection after an old pending request settles across reconnect', async () => {
  const { client, props, changeGeneration } = fixture()
  let settle!: (reply: RpcResponse) => void
  client.sendRequest.mockImplementationOnce(
    () =>
      new Promise<RpcResponse>((resolve) => {
        settle = resolve
      })
  )
  let tree!: ReturnType<typeof create>
  await act(async () => {
    tree = create(createElement(ProjectTaskRecovery, props))
  })
  await act(async () => {
    tree.root.findAllByType(Pressable)[0].props.onPress()
  })
  expect(tree.root.findAllByType(Pressable)[0].props.disabled).toBe(true)
  changeGeneration()
  await act(async () =>
    tree.update(createElement(ProjectTaskRecovery, { ...props, connected: false }))
  )
  await act(async () =>
    settle({
      id: 'old',
      ok: true,
      result: {
        attemptId: props.attemptId,
        address: 'old-chat',
        status: 'unverifiable',
        released: false
      }
    })
  )
  await act(async () => tree.update(createElement(ProjectTaskRecovery, props)))
  expect(tree.root.findAllByType(Pressable)).toHaveLength(1)
  expect(tree.root.findAllByType(Pressable)[0].props.disabled).toBe(false)
  await act(async () => tree.root.findAllByType(Pressable)[0].props.onPress())
  expect(client.sendRequest).toHaveBeenCalledTimes(2)
  expect(tree.root.findAllByType(Pressable)).toHaveLength(2)
  await act(async () => tree.unmount())
})
