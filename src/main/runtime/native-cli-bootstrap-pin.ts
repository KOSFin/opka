import type { NativeCliAccountLaunchRequest } from '../../shared/native-cli-account-launch'
import type { NativeCodexRoutingRuntime } from './native-codex-routing-launch'
import { verifyProjectTaskTerminalProof } from './project-task-terminal-proof'
import { readNativeCodexRoutingPaneOwner } from './native-codex-routing-pane-owner'

export function releaseInheritedCodexBootstrapPin(
  runtime: NativeCodexRoutingRuntime,
  params: NativeCliAccountLaunchRequest
): NativeCliAccountLaunchRequest {
  if (params.provider !== 'codex' || !params.accountId || !params.initialAssignmentOwnerKey) {
    return params
  }
  const proof = verifyProjectTaskTerminalProof(runtime, params.parentTerminal)
  const owner = proof && readNativeCodexRoutingPaneOwner(runtime, params.launchId, proof)
  if (
    !owner ||
    !runtime.getOrchestrationDb().isReleasedAccountPoolBootstrap({
      ownerKey: params.initialAssignmentOwnerKey,
      provider: params.provider,
      accountId: params.accountId,
      ptyId: owner.ptyId,
      incarnationId: owner.incarnationId
    })
  ) {
    return params
  }
  const { accountId: _accountId, initialAssignmentOwnerKey: _ownerKey, ...unbound } = params
  return unbound
}
