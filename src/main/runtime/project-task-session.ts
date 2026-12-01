import { taskSessionCaller } from './project-task-session-caller'
export { taskSessionCaller } from './project-task-session-caller'
import { preserveTaskSessionCheckpoint } from '../project-tasks/task-session-checkpoint'
import { captureTaskTerminalOwner } from './project-task-session-owner'
import {
  currentTaskSessionWorkspaceId,
  projectTaskSessionPlacement
} from './project-task-attempt-source'
import { captureTaskSessionPlacement } from '../project-tasks/task-attempt-placement'
import {
  optionalProjectTaskDelegationContext,
  verifyProjectTaskCallerProject
} from './project-task-delegation'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import type { z } from 'zod'
import type { RpcContext } from './rpc/core'
import type {
  ProjectTaskClaim,
  ProjectTaskProgress,
  ProjectTaskComplete
} from '../../shared/rpc-contract/project-task-workflow-params'
import { projectTaskResources } from './project-task-workflow-service'
import {
  claimTaskSessionInTransaction,
  readTaskSessionAttempt,
  isTaskSessionReleased,
  requireTaskSessionOwner,
  recordTaskSessionProgress
} from '../project-tasks/task-session-attempt'
import { taskFilePath, readTaskText } from '../project-tasks/task-file-io'
import { taskRevision } from '../project-tasks/task-document'
import { writePluginFileAtomically } from '../plugins/plugin-atomic-file-write'
import { exportProjectTaskActivity } from '../project-tasks/task-activity'
import { resumeProjectTask } from './project-task-resume'

export async function claimProjectTaskSession(
  params: z.infer<typeof ProjectTaskClaim>,
  context: RpcContext
) {
  const { caller, ownerKey } = taskSessionCaller(context, params.from)
  const resources = await projectTaskResources(
    context.runtime,
    params.worktree,
    params.expectedExecutionHostId
  )
  await verifyProjectTaskCallerProject(context, resources, params.from)
  const placement = await projectTaskSessionPlacement(context, params.from).catch(() => null)
  const attempt = await resources.workspace.withTaskRevision(
    params.id,
    params.revision,
    async (task, snapshot) => {
      if (snapshot.project.id !== resources.projectId) {
        throw new Error('Project identity changed before mutation')
      }
      let archivedCheckpoint: Awaited<ReturnType<typeof preserveTaskSessionCheckpoint>> = null
      if (!resources.store.active(resources.projectId, task.id)) {
        resources.store.requireReady(
          resources.projectId,
          task,
          snapshot.tasks.filter((entry) => task.depends_on.includes(entry.id)),
          optionalProjectTaskDelegationContext(
            context,
            resources,
            params.from,
            params.delegationCapability
          )
        )
        archivedCheckpoint = await preserveTaskSessionCheckpoint(
          resources.store,
          resources.projectId,
          resources.root,
          task
        )
      }
      return resources.store.transaction(() => {
        resources.store.syncGraph(resources.projectId, resources.root, snapshot.tasks)
        if (
          placement &&
          currentTaskSessionWorkspaceId(context, params.from) !== placement.workspaceId
        ) {
          throw new Error('Attempt execution placement changed before reservation')
        }
        if (taskSessionCaller(context, params.from).ownerKey !== ownerKey) {
          throw new Error('Task caller incarnation changed before reservation')
        }
        const delegation = optionalProjectTaskDelegationContext(
          context,
          resources,
          params.from,
          params.delegationCapability
        )
        if (resources.store.active(resources.projectId, task.id)) {
          const prior = readTaskSessionAttempt(resources.store, resources.projectId, task.id)
          if (!prior || ['completed', 'failed', 'unknown'].includes(prior.nativeStatus)) {
            throw new Error('An active or unverified attempt already owns this task')
          }
          return requireTaskSessionOwner(
            resources.store,
            resources.projectId,
            task,
            prior.id,
            ownerKey,
            false,
            delegation
          )
        }
        const dependencies = snapshot.tasks.filter((entry) => task.depends_on.includes(entry.id))
        resources.store.requireReady(resources.projectId, task, dependencies, delegation)
        const db = resources.store.native
        if (archivedCheckpoint) {
          db.db
            .prepare(
              'UPDATE project_task_session_attempts SET checkpoint_path=? WHERE attempt_id=? AND checkpoint_path=?'
            )
            .run(archivedCheckpoint.path, archivedCheckpoint.attemptId, archivedCheckpoint.source)
        }
        const run =
          db.getCurrentRunForCoordinator(caller) ??
          db.createRun({
            objective: task.title,
            coordinatorHandle: caller.terminalHandle,
            coordinatorPaneKey: caller.paneKey,
            coordinatorOrcaSessionId: caller.orcaSessionId
          })
        const reserved = claimTaskSessionInTransaction(
          resources.store,
          resources.projectId,
          task,
          run.id,
          ownerKey,
          dependencies,
          caller.address,
          delegation ? { ...delegation, runId: run.id } : undefined
        )
        if (!context.orchestrationCaller && caller.terminalHandle) {
          captureTaskTerminalOwner(
            context.runtime,
            resources.store,
            reserved.id,
            caller.terminalHandle
          )
        }
        if (delegation && placement) {
          captureTaskSessionPlacement(resources.store, reserved.id, placement)
        }
        return reserved
      }, resources.workspace.fileBoundary(snapshot))
    }
  )
  await exportProjectTaskActivity(resources.store.native.db)
  resources.workspace.notifyChanged()
  return { attempt, ...(await resumeProjectTask(context.runtime, params.worktree, params.id)) }
}

export async function progressProjectTaskSession(
  params: z.infer<typeof ProjectTaskProgress> | z.infer<typeof ProjectTaskComplete>,
  context: RpcContext
) {
  const { ownerKey } = taskSessionCaller(context, params.from)
  const resources = await projectTaskResources(
    context.runtime,
    params.worktree,
    params.expectedExecutionHostId
  )
  await verifyProjectTaskCallerProject(context, resources, params.from)
  const attempt = await resources.workspace.withTaskRevision(
    params.id,
    params.revision,
    async (task, snapshot) => {
      if (snapshot.project.id !== resources.projectId) {
        throw new Error('Project identity changed before mutation')
      }
      const delegation = optionalProjectTaskDelegationContext(
        context,
        resources,
        params.from,
        params.delegationCapability
      )
      const prior = requireTaskSessionOwner(
        resources.store,
        resources.projectId,
        task,
        params.attempt,
        ownerKey,
        params.release,
        delegation
      )
      if (params.release && isTaskSessionReleased(resources.store, prior.id)) {
        return prior
      }
      const report = 'report' in params ? params.report : undefined
      const resultHash =
        report === undefined
          ? undefined
          : createHash('sha256')
              .update(JSON.stringify([params.checkpoint, report]))
              .digest('hex')
      if (prior.resultHash !== null) {
        if (resultHash === prior.resultHash) {
          return prior
        }
        throw new Error('The result was already submitted; no saved report was overwritten')
      }
      if (['completed', 'failed', 'unknown'].includes(prior.nativeStatus)) {
        throw new Error(
          'The previous attempt is settled or unverifiable; no documents were written'
        )
      }
      const directory = dirname(task.path).replaceAll('\\', '/')
      const checkpointPath = `${directory}/checkpoint.md`
      const reportPath = report === undefined ? undefined : `${directory}/reports/${prior.id}.md`
      const stamp = `Task: ${task.id}\nRevision: ${task.revision}\nAttempt: ${prior.id}\n\n`
      try {
        const checkpoint = await taskFilePath(resources.root, checkpointPath, true)
        await writePluginFileAtomically(checkpoint, stamp + params.checkpoint, { mode: 0o644 })
        if (reportPath && report !== undefined) {
          await writePluginFileAtomically(
            await taskFilePath(resources.root, reportPath, true),
            stamp + report,
            { mode: 0o644 }
          )
        }
      } catch (error) {
        recordTaskSessionProgress(
          resources.store,
          resources.projectId,
          task,
          prior.id,
          ownerKey,
          {
            checkpointPath: prior.checkpointPath,
            blocker:
              'Task documents could not be saved. Repair storage on the owning host and retry; no result was submitted.'
          },
          delegation,
          resources.workspace.fileBoundary(snapshot)
        )
        await exportProjectTaskActivity(resources.store.native.db)
        resources.workspace.notifyChanged()
        throw error
      }
      if (taskRevision(await readTaskText(resources.root, task.path)) !== task.revision) {
        throw new Error('The plan changed while saving; the result was not accepted')
      }
      return recordTaskSessionProgress(
        resources.store,
        resources.projectId,
        task,
        prior.id,
        ownerKey,
        {
          checkpointPath,
          blocker: params.blocker ?? null,
          reportPath,
          resultHash,
          reportText: report,
          release: params.release
        },
        delegation,
        () => {
          if (taskSessionCaller(context, params.from).ownerKey !== ownerKey) {
            throw new Error('Task caller incarnation changed before settlement')
          }
          resources.workspace.fileBoundary(snapshot)()
        }
      )
    }
  )
  await exportProjectTaskActivity(resources.store.native.db)
  resources.workspace.notifyChanged()
  return { attempt, ...(await resumeProjectTask(context.runtime, params.worktree, params.id)) }
}
