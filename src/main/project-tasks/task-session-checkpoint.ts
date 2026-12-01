import { dirname } from 'node:path'
import type { ProjectTaskEntry } from '../../shared/project-task-contract'
import type { TaskWorkflowStore } from './task-workflow-store'
import { readTaskSessionAttempt } from './task-session-attempt'
import { isTaskFileMissing, readTaskText, taskFilePath } from './task-file-io'
import { writePluginFileAtomically } from '../plugins/plugin-atomic-file-write'

export async function preserveTaskSessionCheckpoint(
  store: TaskWorkflowStore,
  projectId: string,
  root: string,
  task: ProjectTaskEntry
) {
  const prior = readTaskSessionAttempt(store, projectId, task.id)
  const directory = dirname(task.path).replaceAll('\\', '/')
  if (!prior?.checkpointPath || prior.checkpointPath !== `${directory}/checkpoint.md`) {
    return null
  }
  let content: string
  try {
    content = await readTaskText(root, prior.checkpointPath)
  } catch (error) {
    if (isTaskFileMissing(error)) {
      return null
    }
    throw error
  }
  const path = `${directory}/reports/${prior.id}-checkpoint.md`
  await writePluginFileAtomically(await taskFilePath(root, path, true), content, { mode: 0o644 })
  return { attemptId: prior.id, source: prior.checkpointPath, path }
}
