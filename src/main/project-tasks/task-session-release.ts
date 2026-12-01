import type { ProjectTaskEntry } from '../../shared/project-task-contract'
import type { DelegationBinding } from '../../shared/project-task-delegation'
import { delegationDigest } from './task-delegation-policy'
import type { TaskWorkflowStore } from './task-workflow-store'
import type { TaskSessionAttempt } from './task-session-attempt'

export function currentTaskPlanApproved(
  store: TaskWorkflowStore,
  projectId: string,
  task: ProjectTaskEntry,
  binding?: DelegationBinding
): boolean {
  const state = store.item(projectId, task.id)
  if (state.archived || state.current_revision !== task.revision) {
    return false
  }
  if (state.approved_revision === task.revision) {
    return true
  }
  const { grant, generation } = store.delegation.read(projectId)
  if (
    !grant ||
    !binding ||
    grant.generation !== generation ||
    (grant.expiresAt !== null && grant.expiresAt <= Date.now()) ||
    delegationDigest(grant.binding) !== delegationDigest(binding) ||
    !grant.actions.includes('approve-plan') ||
    (grant.schema === 1 && grant.taskIds && !grant.taskIds.includes(task.id))
  ) {
    return false
  }
  return !!store.native.db
    .prepare(`SELECT 1 FROM project_task_delegated_plans
    WHERE project_id=? AND task_id=? AND revision=? AND generation=? AND grant_digest=?`)
    .get(projectId, task.id, task.revision, generation, delegationDigest(grant))
}

// Call only after owner or interactive recovery authority is checked in the same transaction.
export function settleTaskSessionRelease(
  store: TaskWorkflowStore,
  projectId: string,
  task: ProjectTaskEntry,
  prior: TaskSessionAttempt,
  ready: boolean,
  detail: string
): TaskSessionAttempt {
  store.native.updateTaskStatus(prior.nativeTaskId, 'failed', detail)
  store.native.db
    .prepare('UPDATE project_task_items SET phase=? WHERE project_id=? AND task_id=?')
    .run(ready ? 'ready' : 'draft', projectId, task.id)
  store.event(projectId, task, 'attempt.released', detail, `release:${prior.id}`)
  return { ...prior, nativeStatus: 'failed' }
}
