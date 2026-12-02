// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/runtime-environment-revision'
import type { PublicKnownRuntimeEnvironment } from '../../../../shared/runtime-environments'
import type { ProjectTaskCatalog } from '../../../../shared/project-task-catalog'
import { useTaskProjectCatalog } from './use-task-project-catalog'

vi.mock('@/store', async () => {
  const { create } = await import('zustand')
  return {
    useAppStore: create(() => ({
      runtimeEnvironments: [],
      runtimeStatusByEnvironmentId: new Map(),
      folderWorkspaces: [],
      projectGroups: [],
      repos: []
    }))
  }
})
vi.mock('@/runtime/runtime-rpc-client', () => ({ callRuntimeRpc: vi.fn() }))

let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  document.body.replaceChildren()
  replaceRuntimeEnvironmentRevisions([])
  vi.clearAllMocks()
})

const environment: PublicKnownRuntimeEnvironment = {
  id: 'remote',
  name: 'Remote',
  createdAt: 1,
  updatedAt: 1,
  lastUsedAt: null,
  runtimeId: null,
  endpoints: [{ id: 'ws', kind: 'websocket', label: 'WS', endpoint: 'ws://localhost' }],
  preferredEndpointId: 'ws'
}
const local: ProjectTaskCatalog = {
  truncated: false,
  projects: [
    { selector: 'folder:local', name: 'Local project', root: '/local', state: 'configured' }
  ]
}
function Probe() {
  const catalog = useTaskProjectCatalog()
  return (
    <div>
      <span>{catalog.projects.map((project) => project.name).join(',')}</span>
      <span>{catalog.loading ? 'Checking' : 'Ready'}</span>
      <span>{catalog.errors.join(',')}</span>
      <button onClick={catalog.refresh}>Refresh</button>
    </div>
  )
}

it('shows local projects before a slow remote and ignores reference-only catalog churn', async () => {
  const remote = Promise.withResolvers<ProjectTaskCatalog>()
  vi.mocked(callRuntimeRpc).mockImplementation((target) =>
    target.kind === 'local' ? Promise.resolve(local) : remote.promise
  )
  useAppStore.setState({ runtimeEnvironments: [environment], folderWorkspaces: [], repos: [] })
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(<Probe />)
  })
  expect(container.textContent).toContain('Local project')
  expect(container.textContent).toContain('Checking')
  expect(callRuntimeRpc).toHaveBeenCalledTimes(2)
  await act(async () => {
    useAppStore.setState({
      runtimeEnvironments: [{ ...environment, updatedAt: 2 }],
      folderWorkspaces: [],
      repos: []
    })
  })
  expect(callRuntimeRpc).toHaveBeenCalledTimes(2)
  await act(async () => {
    remote.resolve({
      truncated: false,
      projects: [
        { selector: 'folder:remote', name: 'Remote project', root: '/remote', state: 'configured' }
      ]
    })
  })
  expect(container.textContent).toContain('Local project,Remote project')
  expect(container.textContent).toContain('Ready')
  await act(async () => {
    container.querySelector('button')?.click()
  })
  expect(callRuntimeRpc).toHaveBeenCalledTimes(4)
})

it('reloads after a host contact edge without reacting to status timestamp churn', async () => {
  vi.mocked(callRuntimeRpc).mockImplementation((target) =>
    target.kind === 'local' ? Promise.resolve(local) : Promise.reject(new Error('Disconnected'))
  )
  useAppStore.setState({
    runtimeEnvironments: [environment],
    runtimeStatusByEnvironmentId: new Map([
      ['remote', { status: null, checkedAt: 1, hostContactEpoch: 0 }]
    ]),
    folderWorkspaces: [],
    repos: []
  })
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(<Probe />))
  expect(callRuntimeRpc).toHaveBeenCalledTimes(2)
  await act(async () => {
    useAppStore.setState({
      runtimeStatusByEnvironmentId: new Map([
        ['remote', { status: null, checkedAt: 2, hostContactEpoch: 0 }]
      ])
    })
  })
  expect(callRuntimeRpc).toHaveBeenCalledTimes(2)
  vi.mocked(callRuntimeRpc).mockResolvedValue(local)
  await act(async () => {
    useAppStore.setState({
      runtimeStatusByEnvironmentId: new Map([
        ['remote', { status: null, checkedAt: 3, hostContactEpoch: 1 }]
      ])
    })
  })
  expect(callRuntimeRpc).toHaveBeenCalledTimes(4)
  expect(container.textContent).not.toContain('Disconnected')
})

it('retains the last valid catalog across contact and refresh but fences re-pairing and removal', async () => {
  const saved = { ...environment, id: 'snapshot-remote', pairingRevision: 1 }
  const remote: ProjectTaskCatalog = {
    truncated: false,
    projects: [
      { selector: 'folder:remote', name: 'Retained remote', root: '/remote', state: 'configured' }
    ]
  }
  const stale = Promise.withResolvers<ProjectTaskCatalog>()
  let mode = 'online'
  vi.mocked(callRuntimeRpc).mockImplementation((target) => {
    if (target.kind === 'local') {
      return Promise.resolve(local)
    }
    if (mode === 'pending') {
      return stale.promise
    }
    return mode === 'online' ? Promise.resolve(remote) : Promise.reject(new Error('Disconnected'))
  })
  replaceRuntimeEnvironmentRevisions([saved])
  useAppStore.setState({
    runtimeEnvironments: [saved],
    runtimeStatusByEnvironmentId: new Map(),
    folderWorkspaces: [],
    repos: []
  })
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(<Probe />))
  expect(container.textContent).toContain('Retained remote')
  mode = 'offline'
  await act(async () =>
    useAppStore.setState({
      runtimeStatusByEnvironmentId: new Map([
        [saved.id, { status: null, checkedAt: 1, connectionGeneration: 1, hostContactEpoch: 1 }]
      ])
    })
  )
  expect(container.textContent).toContain('Retained remote')
  expect(container.textContent).toContain('Reconnect')
  await act(async () => container.querySelector('button')?.click())
  expect(container.textContent).toContain('Retained remote')
  expect(container.textContent).toContain('Local project')
  mode = 'online'
  await act(async () =>
    useAppStore.setState({
      runtimeStatusByEnvironmentId: new Map([
        [saved.id, { status: null, checkedAt: 2, connectionGeneration: 2, hostContactEpoch: 2 }]
      ])
    })
  )
  expect(container.textContent).toContain('Retained remote')
  expect(container.textContent).not.toContain('Reconnect')
  mode = 'pending'
  await act(async () => container.querySelector('button')?.click())
  mode = 'offline'
  await act(async () => {
    replaceRuntimeEnvironmentRevisions([{ ...saved, pairingRevision: 2 }])
    useAppStore.setState({ runtimeEnvironments: [{ ...saved, pairingRevision: 2 }] })
  })
  expect(container.textContent).not.toContain('Retained remote')
  await act(async () => stale.resolve(remote))
  expect(container.textContent).not.toContain('Retained remote')
  await act(async () => {
    replaceRuntimeEnvironmentRevisions([])
    useAppStore.setState({ runtimeEnvironments: [] })
  })
  expect(container.textContent).not.toContain('Reconnect')
  await act(async () => {
    replaceRuntimeEnvironmentRevisions([saved])
    useAppStore.setState({ runtimeEnvironments: [saved] })
  })
  expect(container.textContent).not.toContain('Retained remote')
})

it('retains failed targets independently when host labels match and drops a successful empty catalog', async () => {
  const peers = ['duplicate-a', 'duplicate-b'].map((id) => ({
    ...environment,
    id,
    name: 'Same label'
  }))
  let offline = false
  vi.mocked(callRuntimeRpc).mockImplementation((target) => {
    if (target.kind === 'local') {
      return Promise.resolve(local)
    }
    if (offline) {
      return target.environmentId === 'duplicate-a'
        ? Promise.reject(new Error('Disconnected'))
        : Promise.resolve({ truncated: false, projects: [] })
    }
    return Promise.resolve({
      truncated: false,
      projects: [
        {
          selector: `folder:${target.environmentId}`,
          root: `/${target.environmentId}`,
          name: target.environmentId,
          state: 'configured'
        }
      ]
    })
  })
  useAppStore.setState({ runtimeEnvironments: peers, runtimeStatusByEnvironmentId: new Map() })
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(<Probe />))
  expect(container.textContent).toContain('duplicate-a')
  expect(container.textContent).toContain('duplicate-b')
  offline = true
  await act(async () => container.querySelector('button')?.click())
  expect(container.textContent).toContain('duplicate-a')
  expect(container.textContent).not.toContain('duplicate-b')
})

it('keeps offline A when B changes pairing, retains incomplete scopes, and evicts a complete empty catalog', async () => {
  const peers = ['scope-a', 'scope-b'].map((id) => ({ ...environment, id, pairingRevision: 1 }))
  let phase = 'online'
  vi.mocked(callRuntimeRpc).mockImplementation((target) => {
    if (target.kind === 'local') {
      return Promise.resolve(local)
    }
    if (phase === 'offline') {
      return Promise.reject(new Error('Disconnected'))
    }
    const incomplete = phase === 'truncated'
    return Promise.resolve({
      truncated: incomplete,
      projects:
        phase === 'online'
          ? [
              {
                selector: `folder:${target.environmentId}`,
                root: `/${target.environmentId}`,
                name: target.environmentId,
                state: 'configured'
              }
            ]
          : []
    })
  })
  replaceRuntimeEnvironmentRevisions(peers)
  useAppStore.setState({ runtimeEnvironments: peers, runtimeStatusByEnvironmentId: new Map() })
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(<Probe />))
  phase = 'truncated'
  await act(async () => container.querySelector('button')?.click())
  expect(container.textContent).toContain('scope-a')
  expect(container.textContent).toContain('scope-b')
  expect(container.textContent).toContain('project limit reached')
  phase = 'offline'
  const changed = [peers[0], { ...peers[1], pairingRevision: 2 }]
  await act(async () => {
    replaceRuntimeEnvironmentRevisions(changed)
    useAppStore.setState({ runtimeEnvironments: changed })
  })
  expect(container.textContent).toContain('scope-a')
  expect(container.textContent).not.toContain('scope-b')
  phase = 'empty'
  await act(async () => container.querySelector('button')?.click())
  expect(container.textContent).not.toContain('scope-a')
  phase = 'online'
  await act(async () => container.querySelector('button')?.click())
  expect(container.textContent).toContain('scope-a')
  phase = 'offline'
  await act(async () => {
    replaceRuntimeEnvironmentRevisions([])
    replaceRuntimeEnvironmentRevisions(changed)
    useAppStore.setState({ runtimeEnvironments: changed })
  })
  expect(container.textContent).not.toContain('scope-a')
  expect(container.textContent).not.toContain('scope-b')
  replaceRuntimeEnvironmentRevisions([])
})
