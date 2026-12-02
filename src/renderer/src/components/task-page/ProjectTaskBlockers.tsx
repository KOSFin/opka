import type { ProjectTaskWorkflow } from '../../../../shared/project-task-workflow'

export function ProjectTaskBlockers({ workflow }: { workflow: ProjectTaskWorkflow }) {
  return (
    <>
      {!!workflow.blockingTasks?.length && (
        <p role="status" className="break-all text-xs text-muted-foreground">
          Child tasks or dependencies awaiting acceptance:{' '}
          {workflow.blockingTasks
            .map((entry) => `${entry.taskId}, revision ${entry.revision ?? 'missing document'}`)
            .join('; ')}
        </p>
      )}
      {workflow.blockingAttemptId && (
        <p role="status" className="break-all text-xs text-muted-foreground">
          Blocking attempt: {workflow.blockingAttemptId}. Open Activity to inspect or transfer its
          task authority.
        </p>
      )}
    </>
  )
}
