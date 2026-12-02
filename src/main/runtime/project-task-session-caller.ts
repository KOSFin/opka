import { createHash } from 'node:crypto'
import type { RpcContext } from './rpc/core'
import { resolveOrchestrationCaller } from './rpc/methods/orchestration/runs/run-scope'
import { verifyProjectTaskTerminalProof } from './project-task-terminal-proof'

export function taskSessionCaller(context: RpcContext, from: string | undefined) {
  if (context.pairedDeviceId) {
    throw new Error(
      'Take the task from the agent on its owning execution host, not a paired client'
    )
  }
  const evidence = context.orchestrationCompatibilityEvidence
  if (!context.orchestrationCaller && !evidence) {
    throw new Error(
      'Run this command inside an Opka agent chat or terminal with its injected identity'
    )
  }
  const authority = context.orchestrationCaller
    ? null
    : evidence?.terminalTaskProof !== undefined
      ? verifyProjectTaskTerminalProof(context.runtime, evidence)
      : context.runtime.verifyOrchestrationCompatibilityCaller(evidence, {
          currentRuntimeLaunchSufficient: true
        })
  if (!context.orchestrationCaller && !authority) {
    throw new Error('The owning host could not verify this terminal identity; no task was taken')
  }
  const caller = resolveOrchestrationCaller(context.runtime, {
    callerTerminalHandle: from ?? evidence?.terminalHandle ?? '',
    callerEvidence: evidence,
    callerAuthority: authority ?? context.orchestrationCompatibilityCallerAuthority,
    callerSession: context.orchestrationCaller,
    requireStablePane: true
  })
  if (
    authority &&
    (caller.terminalHandle !== authority.terminalHandle || caller.paneKey !== authority.paneKey)
  ) {
    throw new Error(
      'The terminal caller does not match its owning host identity; no task was taken'
    )
  }
  const ownerKey = createHash('sha256')
    .update(
      JSON.stringify(
        context.orchestrationCaller
          ? ['session', caller.orcaSessionId]
          : evidence?.terminalTaskProof && authority
            ? [
                'terminal-proof',
                authority.processIncarnation,
                caller.paneKey,
                evidence.terminalTaskProof
              ]
            : ['terminal', caller.terminalHandle, caller.paneKey, evidence?.launchToken]
      )
    )
    .digest('hex')
  return { caller, ownerKey }
}
