// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/runtime-environment-revision'
import type { PublicKnownRuntimeEnvironment } from '../../../../shared/runtime-environments'
import type { ProjectTaskBoard } from '../../../../shared/project-task-board'
import {
  cachedProjectTaskBoard,
  createProjectTaskClient,
  invalidateProjectTaskBoard,
  projectTaskCall,
  readProjectTaskBoard
} from './project-task-client'
import { useProjectTaskBoard } from './use-project-task-board'
import { useTaskProjectOverview } from './use-task-project-overview'
import type { TaskProjectScope } from './project-task-projects'

vi.mock('@/store', async () => {
  const { create } = await import('zustand')
  return { useAppStore: create(() => ({ runtimeEnvironments: [] })) }
})
vi.mock('@/runtime/runtime-rpc-client', () => ({ callRuntimeRpc: vi.fn() }))
vi.mock('@/runtime/runtime-rpc-subscribe', () => ({
  subscribeRuntimeRpc: vi.fn(async () => ({ unsubscribe: vi.fn() }))
}))

const target = { kind: 'environment', environmentId: 'board-remote' } as const
const selector = 'folder:same-root'
const environment: PublicKnownRuntimeEnvironment = {
  id: target.environmentId,
  name: 'Remote',
  createdAt: 1,
  updatedAt: 1,
  lastUsedAt: null,
  runtimeId: null,
  endpoints: [],
  preferredEndpointId: 'ws'
}
const board = (name: string, total = 0): ProjectTaskBoard => ({
  project: { schema: 1, id: name, repos: {}, sources: [] },
  executionHostId: name,
  total,
  tasks: [],
  diagnostics: []
})
const scopes: TaskProjectScope[] = [
  {
    key: 'same-root',
    selector,
    root: '/same-root',
    name: 'Remote project',
    hostLabel: 'Remote',
    state: 'configured',
    target
  }
]
let root: Root | undefined
function pair(revision?: number) {
  const environments = revision === undefined ? [] : [{ ...environment, pairingRevision: revision }]
  replaceRuntimeEnvironmentRevisions(environments)
  useAppStore.setState({ runtimeEnvironments: environments })
}
function Probe({ overview = false }: { overview?: boolean }) {
  const current = useProjectTaskBoard(target, selector)
  const all = useTaskProjectOverview(overview ? scopes : [], '*', 0, 16)
  return (
    <div>
      <span data-board>{current.board?.executionHostId}</span>
      <span data-overview>{all.views.map((view) => view.board.executionHostId).join(',')}</span>
      <span>{current.error}</span>
      <button onClick={current.refresh}>Refresh</button>
    </div>
  )
}
async function mount(overview = false) {
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(<Probe overview={overview} />))
  return container
}
afterEach(() => {
  act(() => root?.unmount())
  document.body.replaceChildren()
  pair()
  vi.clearAllMocks()
})

it('retains the same-pair board on failed refresh, but hides loaded and cached boards when pairing changes', async () => {
  pair(1)
  vi.mocked(callRuntimeRpc).mockResolvedValue(board('old-peer'))
  const container = await mount(true)
  expect(container.querySelector('[data-board]')?.textContent).toBe('old-peer')
  expect(container.querySelector('[data-overview]')?.textContent).toBe('old-peer')
  vi.mocked(callRuntimeRpc).mockRejectedValue(new Error('Disconnected'))
  await act(async () => container.querySelector('button')?.click())
  expect(container.querySelector('[data-board]')?.textContent).toBe('old-peer')
  expect(cachedProjectTaskBoard(target, selector)?.executionHostId).toBe('old-peer')
  expect(container.textContent).toContain('Reconnect')
  const pending = Promise.withResolvers<ProjectTaskBoard>()
  vi.mocked(callRuntimeRpc).mockReturnValue(pending.promise)
  await act(async () => container.querySelector('button')?.click())
  vi.mocked(callRuntimeRpc).mockRejectedValue(new Error('Disconnected'))
  await act(async () => pair(2))
  expect(container.textContent).not.toContain('old-peer')
  expect(cachedProjectTaskBoard(target, selector)).toBeUndefined()
  await act(async () => pending.resolve(board('late-old-peer')))
  expect(container.textContent).not.toContain('old-peer')
  vi.mocked(callRuntimeRpc).mockResolvedValue(board('new-peer'))
  await act(async () => container.querySelector('button')?.click())
  expect(container.querySelector('[data-board]')?.textContent).toBe('new-peer')
  vi.mocked(callRuntimeRpc).mockRejectedValue(new Error('Disconnected'))
  await act(async () => {
    pair()
    pair(2)
  })
  expect(container.textContent).not.toContain('new-peer')
})

it('rejects a response from the replaced pair before requesting another page', async () => {
  pair(1)
  const first = Promise.withResolvers<ProjectTaskBoard>()
  vi.mocked(callRuntimeRpc).mockReturnValue(first.promise)
  const read = readProjectTaskBoard(target, selector)
  const rejected = expect(read).rejects.toThrow('Host pairing changed')
  pair(2)
  first.resolve(board('old-peer', 101))
  await rejected
  expect(callRuntimeRpc).toHaveBeenCalledTimes(1)
  expect(callRuntimeRpc).toHaveBeenCalledWith(
    target,
    'projectTask.board',
    expect.anything(),
    expect.objectContaining({ expectedEnvironmentPairingRevision: 1 })
  )
  expect(cachedProjectTaskBoard(target, selector)).toBeUndefined()
})

it('discards pending and saved snapshots on removal even when a peer reuses its former revision', async () => {
  pair(1)
  vi.mocked(callRuntimeRpc).mockResolvedValue(board('removed-peer'))
  await readProjectTaskBoard(target, selector)
  const pending = Promise.withResolvers<ProjectTaskBoard>()
  vi.mocked(callRuntimeRpc).mockReturnValue(pending.promise)
  invalidateProjectTaskBoard(target, selector)
  const read = readProjectTaskBoard(target, selector)
  const rejected = expect(read).rejects.toThrow('Host pairing changed')
  pair()
  pair(1)
  pending.resolve(board('late-removed-peer'))
  await rejected
  expect(cachedProjectTaskBoard(target, selector)).toBeUndefined()
})

it.each(['move', 'inspectSession', 'releaseSession', 'approve', 'create'])(
  'rejects stale %s confirmation before sending to a replacement with the same host and task identity',
  async (operation) => {
    pair(1)
    const client = createProjectTaskClient(target, selector, board('local'))
    const confirm = () =>
      projectTaskCall(client, operation, { id: 'same-task', revision: 'a'.repeat(64) })
    pair(2)
    await expect(confirm()).rejects.toThrow('Host pairing changed')
    expect(callRuntimeRpc).not.toHaveBeenCalled()
  }
)

it('keeps same-pair actions bound while queued and rejects old results after a pairing change', async () => {
  pair(1)
  const client = createProjectTaskClient(target, selector, board('local'))
  const pending = Promise.withResolvers<ProjectTaskBoard>()
  vi.mocked(callRuntimeRpc).mockReturnValue(pending.promise)
  const result = projectTaskCall(client, 'inspectSession')
  const rejected = expect(result).rejects.toThrow('Host pairing changed')
  const options = vi.mocked(callRuntimeRpc).mock.calls[0]?.[3]
  expect(options?.expectedEnvironmentPairingRevision).toBe(1)
  expect(() => options?.beforeSend?.()).not.toThrow()
  pair(2)
  expect(() => options?.beforeSend?.()).toThrow('Host pairing changed')
  pending.resolve(board('local'))
  await rejected
})

it('retains the mounted same-pair snapshot when the bounded cache expires during an offline refresh', async () => {
  pair(1)
  vi.mocked(callRuntimeRpc).mockResolvedValue(board('last-valid-peer'))
  const container = await mount(true)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
  try {
    expect(cachedProjectTaskBoard(target, selector)).toBeUndefined()
    vi.mocked(callRuntimeRpc).mockRejectedValue(new Error('Disconnected'))
    await act(async () => container.querySelector('button')?.click())
    expect(container.querySelector('[data-board]')?.textContent).toBe('last-valid-peer')
    expect(container.textContent).toContain('Reconnect')
  } finally {
    clock.mockRestore()
  }
})
