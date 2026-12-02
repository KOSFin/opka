import '../rpc/unused-default-rpc-methods.test-fixture'
import { describe, expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from '../orca-runtime'
import { RpcDispatcher } from '../rpc/dispatcher'
import { PROJECT_TASK_SESSION_METHODS } from '../rpc/methods/project-task-session'
import { MOBILE_RPC_METHOD_ROUTES } from './runtime-rpc-mobile-method-routing'
import { denyRpcMethodForCaller } from '../rpc/rpc-caller-scope'
import { PROJECT_TASK_WORKFLOW_METHODS } from '../rpc/methods/project-task-workflow'
import { requireInteractiveTaskOperator } from '../project-task-workflow-service'

const PHONE_TASK_METHODS = [
  'projectTask.catalog',
  'projectTask.create',
  'projectTask.update',
  'projectTask.move',
  'projectTask.board',
  'projectTask.show',
  'projectTask.documents',
  'projectTask.resume',
  'projectTask.policy.read',
  'projectTask.policy.propose',
  'projectTask.policy.confirm',
  'projectTask.approve',
  'projectTask.inspectSession',
  'projectTask.releaseSession',
  'projectTask.decide'
]

describe('phone task workflow authorization', () => {
  it.each(['inspectSession', 'releaseSession'])(
    'admits paired-mobile %s through the dispatcher with operator and parameter fences',
    async (action) => {
      const runtime = new OrcaRuntimeService()
      const reached = vi
        .spyOn(runtime, 'ensureStructuredAgentSessionHost')
        .mockRejectedValue(new Error('recovery handler reached'))
      const dispatcher = new RpcDispatcher({ runtime, methods: PROJECT_TASK_SESSION_METHODS })
      const method = `projectTask.${action}`
      const params = {
        worktree: 'id:synthetic-project',
        id: 'synthetic-task',
        revision: 'a'.repeat(64),
        expectedExecutionHostId: 'synthetic-host',
        attempt: '11111111-1111-4111-8111-111111111111',
        mode: 'transfer'
      }
      const request = (value: object) => ({
        id: 'mobile-recovery',
        authToken: 'unused',
        method,
        params: value
      })
      const mobile = { callerScope: { kind: 'mobile' as const }, pairedDeviceId: 'synthetic-phone' }
      try {
        const admitted = await dispatcher.dispatch(request(params), mobile)
        expect(admitted).toMatchObject({
          ok: false,
          error: { message: 'recovery handler reached' }
        })
        expect(reached).toHaveBeenCalledTimes(1)
        reached.mockClear()
        for (const field of [
          'attempt',
          'expectedExecutionHostId',
          ...(action === 'releaseSession' ? ['revision'] : [])
        ]) {
          const rejected = await dispatcher.dispatch(
            request({ ...params, [field]: undefined }),
            mobile
          )
          expect(rejected).toMatchObject({ ok: false, error: { code: 'invalid_argument' } })
        }
        const unbound = await dispatcher.dispatch(request(params), {
          callerScope: { kind: 'mobile' },
          clientKind: 'mobile'
        })
        expect(unbound).toMatchObject({
          ok: false,
          error: { message: expect.stringContaining('requires confirmation') }
        })
        expect(reached).not.toHaveBeenCalled()
      } finally {
        reached.mockRestore()
      }
    }
  )

  it.each(PHONE_TASK_METHODS)('routes %s to its execution host', (name) => {
    expect(MOBILE_RPC_METHOD_ROUTES.get(name)).toBe('execution-host')
    expect(denyRpcMethodForCaller({ kind: 'mobile' }, name, 'workspace')).toBeNull()
    expect(
      denyRpcMethodForCaller({ kind: 'mobile', delegated: true }, name, 'workspace')
    ).toBeNull()
  })

  it.each([
    'approveDelegated',
    'decideDelegated',
    'reviewSubmit',
    'claim',
    'progress',
    'complete',
    'start',
    'stop',
    'delete',
    'archive',
    'rename',
    'init',
    'agentSettings'
  ])('does not grant the phone agent or administrative action %s', (action) => {
    expect(
      denyRpcMethodForCaller({ kind: 'mobile' }, `projectTask.${action}`, 'workspace')
    ).not.toBeNull()
  })

  it.each(['approve', 'decide'])('requires owner and revision fences for %s', (action) => {
    const method = PROJECT_TASK_WORKFLOW_METHODS.find(
      (entry) => entry.name === `projectTask.${action}`
    )
    expect(method).toBeDefined()
    const params = {
      worktree: 'id:synthetic-project',
      id: 'synthetic-task',
      revision: 'a'.repeat(64),
      expectedExecutionHostId: 'synthetic-host',
      action: 'accept',
      reason: 'Reviewed the result'
    }
    expect(method?.params?.safeParse(params).success).toBe(true)
    expect(method?.params?.safeParse({ ...params, revision: undefined }).success).toBe(false)
    expect(
      method?.params?.safeParse({ ...params, expectedExecutionHostId: undefined }).success
    ).toBe(false)
  })

  it('keeps unbound task operators out of approval actions', () => {
    expect(() => requireInteractiveTaskOperator({})).toThrow('requires confirmation')
  })
})
