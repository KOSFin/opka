import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { ProjectTaskEntry } from '../../../../shared/project-task-contract'
import type { ProjectTaskAttempt } from '../../../../shared/project-task-workflow'
import { projectTaskCall, type ProjectTaskClient } from './project-task-client'
import { ProjectTaskConfirm, type ProjectTaskConfirmation } from './ProjectTaskConfirm'

type Inspection = {
  attemptId: string
  status: 'live' | 'unverifiable' | 'exited'
  address: string | null
  released: boolean
}

export function ProjectTaskRecovery({
  client,
  task,
  attempt,
  refresh
}: {
  client: ProjectTaskClient
  task: ProjectTaskEntry
  attempt: ProjectTaskAttempt
  refresh: () => void
}) {
  const [inspection, setInspection] = useState<Inspection | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmation, setConfirmation] = useState<ProjectTaskConfirmation | null>(null)
  const params = { id: task.id, revision: task.revision, attempt: attempt.id }
  return (
    <div className="space-y-2">
      <Button
        variant="outline"
        disabled={busy}
        onClick={() => {
          setBusy(true)
          setError('')
          setInspection(null)
          void projectTaskCall<Inspection>(client, 'inspectSession', params)
            .then(setInspection)
            .catch((cause: unknown) =>
              setError(cause instanceof Error ? cause.message : String(cause))
            )
            .finally(() => setBusy(false))
        }}
      >
        Inspect task owner
      </Button>
      {inspection && !inspection.released && (
        <>
          <p className="break-all text-xs text-muted-foreground" role="status">
            Owner: {inspection.address ?? 'recorded terminal'} · {inspection.status}.
            {inspection.status === 'unverifiable' &&
              ' Exit has not been confirmed. The process may still be running.'}
          </p>
          <Button
            variant="outline"
            onClick={() =>
              setConfirmation({
                title:
                  inspection.status === 'exited'
                    ? 'Release exited attempt'
                    : 'Transfer task authority',
                description: `Attempt ${attempt.id}. Owner ${inspection.address ?? 'recorded terminal'} is ${inspection.status}. Current revision ${task.revision}. This revokes the previous chat’s task authority and returns the card for a new claim when approved. Its process is not stopped and may continue editing files. The plan, approval and saved history are retained.`,
                run: async () => {
                  await projectTaskCall(client, 'releaseSession', {
                    ...params,
                    mode: inspection.status === 'exited' ? 'exited' : 'transfer',
                    ...(inspection.status === 'unverifiable'
                      ? { acknowledgeUnverifiable: true }
                      : {})
                  })
                  setInspection(null)
                  refresh()
                }
              })
            }
          >
            {inspection.status === 'exited' ? 'Release exited attempt' : 'Transfer task authority'}
          </Button>
        </>
      )}
      {inspection?.released && (
        <p role="status" className="text-xs text-muted-foreground">
          This attempt was already released. Refresh the task to see its current owner.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <ProjectTaskConfirm action={confirmation} onClose={() => setConfirmation(null)} />
    </div>
  )
}
