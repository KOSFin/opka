import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { projectTaskTemplate } from '../../src/shared/project-task-template.ts'
import { PROJECT_TASK_PROJECT_AGENTS_CAPABILITY } from '../../src/shared/project-task-delegation.ts'
import {
  prepareAndroidTaskRecoveryFixture,
  runDelegatedTerminalFixture,
  setProjectAgentsPolicy
} from './opka-android-task-recovery-fixture.mjs'

export async function verifyProjectAgentsPersistence({
  call,
  operator,
  projectRoot,
  profile,
  worktree,
  executionHostId,
  projectGroupId,
  recoveryTask,
  onTerminal,
  closeTerminal,
  restartHost
}) {
  const target = { worktree, expectedExecutionHostId: executionHostId }
  const scope = { ...target, capability: PROJECT_TASK_PROJECT_AGENTS_CAPABILITY }
  const policy = await operator.call('projectTask.policy.read', scope)
  assert.equal(policy.generation, 1)
  assert.equal(policy.grant.schema, 2)
  assert.equal(policy.grant.expiresAt, null)
  const history = await call('projectTask.workflow', { worktree, id: recoveryTask.id })
  assert.ok(history.attempts.some((attempt) => attempt.id === recoveryTask.attempt))
  await closeTerminal()
  const restartedOperator = await restartHost()
  try {
    assert.deepEqual(await restartedOperator.call('projectTask.policy.read', scope), policy)
    const restored = await call('projectTask.workflow', { worktree, id: recoveryTask.id })
    assert.ok(
      restored.attempts.some(
        (attempt) => attempt.id === recoveryTask.attempt && attempt.session?.checkpointPath
      )
    )
    for (const event of history.events) {
      assert.ok(
        restored.events.some(
          (entry) => entry.sequence === event.sequence && entry.kind === event.kind
        )
      )
    }
    await prepareAndroidTaskRecoveryFixture({
      call,
      operator: restartedOperator,
      projectRoot,
      profile,
      worktree,
      executionHostId,
      onTerminal,
      afterRestart: true
    })
    await closeTerminal()
    const title = 'Native QA delegation denied'
    const task = await call('projectTask.create', {
      ...target,
      source: 'project',
      slug: 'native-qa-delegation-denied',
      content: projectTaskTemplate({
        id: `task-${randomUUID()}`,
        title,
        goal: 'Foreign project and revoked delegation must not approve or reserve a task.'
      })
    })
    const foreignRoot = join(dirname(projectRoot), 'foreign-project')
    mkdirSync(foreignRoot)
    const foreign = await call('folderWorkspace.create', {
      projectGroupId,
      name: 'Foreign project session',
      folderPath: foreignRoot
    })
    const foreignWorktree = `folder:${foreign.folderWorkspace.id}`
    await call('projectTask.init', {
      worktree: foreignWorktree,
      expectedExecutionHostId: executionHostId
    })
    const refused = async (mode, placement, directory) => {
      const receipt = await runDelegatedTerminalFixture({
        call,
        projectRoot: directory,
        profile,
        worktree: placement,
        onTerminal,
        title,
        secondTitle: worktree,
        mode
      })
      assert.deepEqual(receipt, { denied: true, approveDenied: true, claimDenied: true })
      const workflow = await call('projectTask.workflow', { worktree, id: task.id })
      assert.equal(workflow.attempts.length, 0)
      assert.equal(workflow.approvedRevision, null)
      assert.equal(
        workflow.events.some((event) => event.kind === 'plan.delegated'),
        false
      )
      await closeTerminal()
    }
    await refused('delegated-denied-foreign', foreignWorktree, foreignRoot)
    await setProjectAgentsPolicy(restartedOperator, target, 1, null)
    const revoked = await restartedOperator.call('projectTask.policy.read', scope)
    assert.equal(revoked.generation, 2)
    assert.equal(revoked.grant, null)
    await refused('delegated-denied-revoked', worktree, projectRoot)
    return {
      cleanHostRestart: true,
      policyPersisted: true,
      historyPersisted: true,
      newCardsAfterRestart: 2,
      noRepeatedGrant: true,
      foreignApprovalAndClaimDenied: true,
      revokedApprovalAndClaimDenied: true,
      deniedCasesCreatedNoAdmission: true,
      noModel: true
    }
  } finally {
    restartedOperator.dispose()
  }
}
