import type { z } from 'zod'
import type {
  ProjectTaskSessionInspect,
  ProjectTaskSessionRelease
} from '../../shared/rpc-contract/project-task-workflow-params'
import type { RpcContext } from './rpc/core'
import { projectTaskBinding } from './project-task-delegation'
import { taskSessionOwnerVerdict } from './project-task-session-owner'
import {
  projectTaskResources,
  requireInteractiveTaskOperator,
  taskWorkflowAction
} from './project-task-workflow-service'
import {
  readTaskSessionAttempt,
  isTaskSessionReleased
} from '../project-tasks/task-session-attempt'
import {
  currentTaskPlanApproved,
  settleTaskSessionRelease
} from '../project-tasks/task-session-release'

export async function inspectProjectTaskSession(
  params: z.infer<typeof ProjectTaskSessionInspect>,
  context: RpcContext
) {
  requireInteractiveTaskOperator(context)
  await context.runtime.ensureStructuredAgentSessionHost()
  const resources = await projectTaskResources(
    context.runtime,
    params.worktree,
    params.expectedExecutionHostId
  )
  const attempt = readTaskSessionAttempt(
    resources.store,
    resources.projectId,
    params.id,
    params.attempt
  )
  if (!attempt) {
    throw new Error('No existing-chat attempt belongs to this project task')
  }
  return {
    attemptId: attempt.id,
    address: attempt.ownerAddress,
    status: taskSessionOwnerVerdict(context.runtime, resources.store, attempt),
    released: isTaskSessionReleased(resources.store, attempt.id)
  }
}

export async function releaseProjectTaskSession(
  params: z.infer<typeof ProjectTaskSessionRelease>,
  context: RpcContext
) {
  requireInteractiveTaskOperator(context)
  await context.runtime.ensureStructuredAgentSessionHost()
  return taskWorkflowAction(context.runtime, params, (resources, task) => {
    const { store, projectId } = resources
    const attempt = readTaskSessionAttempt(store, projectId, task.id, params.attempt)
    if (!attempt) {
      throw new Error('No existing-chat attempt belongs to this project task')
    }
    if (isTaskSessionReleased(store, attempt.id)) {
      return
    }
    if (
      store.item(projectId, task.id).archived ||
      readTaskSessionAttempt(store, projectId, task.id)?.id !== attempt.id ||
      attempt.resultHash !== null ||
      attempt.nativeStatus === 'unknown' ||
      store.native.db
        .prepare('SELECT 1 FROM dispatch_contexts WHERE task_id=?')
        .get(attempt.nativeTaskId)
    ) {
      throw new Error(
        'Only the latest existing-chat attempt without a submitted result can be released'
      )
    }
    const status = taskSessionOwnerVerdict(context.runtime, store, attempt)
    const allowed =
      params.mode === 'exited'
        ? status === 'exited'
        : status === 'live' ||
          (status === 'unverifiable' && params.acknowledgeUnverifiable === true)
    if (!allowed) {
      throw new Error(
        `Attempt ${attempt.id} owner is ${status}; refresh its status before release or explicit transfer`
      )
    }
    const binding = store.delegation.read(projectId).grant
      ? projectTaskBinding(context, resources)
      : undefined
    settleTaskSessionRelease(
      store,
      projectId,
      task,
      attempt,
      currentTaskPlanApproved(store, projectId, task, binding),
      `Operator ${params.mode === 'transfer' ? `transferred authority from the ${status} owner` : 'released the confirmed exited owner'}; attempt ${attempt.id}; owner ${attempt.ownerAddress ?? 'recorded terminal'}; chat and process were not stopped`
    )
  })
}
