import { createHash } from 'node:crypto'
import { z } from 'zod'
import { parseOrcaSessionAddress } from '../../shared/orca-session-address'
import { agentSessionLeaseOwnerVerdict } from '../../shared/agent-session-lease-adjudication'
import {
  readAgentSessionRecordStore,
  resolveLineageRunningSession
} from './orchestration/structured-session-lineage'
import type { OrcaRuntimeService } from './orca-runtime'
import type { TaskWorkflowStore } from '../project-tasks/task-workflow-store'
import type { TaskSessionAttempt } from '../project-tasks/task-session-attempt'

const TerminalOwner = z.object({
  ptyId: z.string().min(1),
  handle: z.string().min(1),
  incarnation: z.string().min(1)
})

export function captureTaskTerminalOwner(
  runtime: OrcaRuntimeService,
  store: TaskWorkflowStore,
  attemptId: string,
  handle: string
): void {
  const authority = runtime.getOrchestrationDispatchAuthority(handle)
  if (!authority?.ptyId || !authority.processIncarnation || authority.hostScope.kind !== 'local') {
    return
  }
  store.native.db
    .prepare(`INSERT INTO project_task_session_owners(attempt_id,identity_json)
    VALUES (?,?) ON CONFLICT(attempt_id) DO NOTHING`)
    .run(
      attemptId,
      JSON.stringify({
        ptyId: authority.ptyId,
        handle,
        incarnation: authority.processIncarnation
      })
    )
}

export function taskSessionOwnerVerdict(
  runtime: OrcaRuntimeService,
  store: TaskWorkflowStore,
  attempt: TaskSessionAttempt
): 'live' | 'unverifiable' | 'exited' {
  const sessionId = parseOrcaSessionAddress(attempt.ownerAddress)
  if (sessionId) {
    const expected = createHash('sha256')
      .update(JSON.stringify(['session', sessionId]))
      .digest('hex')
    if (expected !== attempt.ownerKey) {
      return 'unverifiable'
    }
    const records = readAgentSessionRecordStore()
    const running = resolveLineageRunningSession(records, sessionId)
    if (running.kind !== 'here') {
      return 'unverifiable'
    }
    const lease = running.record.lease
    if (lease.unreconciled) {
      return 'unverifiable'
    }
    return agentSessionLeaseOwnerVerdict(lease)
  }
  const row = store.native.db
    .prepare('SELECT identity_json FROM project_task_session_owners WHERE attempt_id=?')
    .get(attempt.id)
  if (typeof row?.identity_json !== 'string') {
    return 'unverifiable'
  }
  let identityData: unknown
  try {
    identityData = JSON.parse(row.identity_json)
  } catch {
    return 'unverifiable'
  }
  const parsed = TerminalOwner.safeParse(identityData)
  if (!parsed.success) {
    return 'unverifiable'
  }
  const identity = parsed.data
  const verdict = runtime.getPtyLivenessVerdict(identity.ptyId)?.status
  if (runtime.getTerminalProcessIncarnation(identity.handle) !== identity.incarnation) {
    return 'unverifiable'
  }
  if (verdict === 'exited') {
    return 'exited'
  }
  const current = runtime.getOrchestrationDispatchAuthority(identity.handle)
  return verdict === 'live' &&
    current?.hostScope.kind === 'local' &&
    current.ptyId === identity.ptyId &&
    current.processIncarnation === identity.incarnation
    ? 'live'
    : 'unverifiable'
}
