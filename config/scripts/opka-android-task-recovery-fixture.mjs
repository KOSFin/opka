import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { projectTaskTemplate } from '../../src/shared/project-task-template.ts'
import { quotePosixShell } from '../../src/shared/shell-argument-quoting.ts'
import { FORK_TASK_TERMINAL_FIXTURE } from '../../tests/e2e/helpers/fork-task-terminal-fixture.ts'

export async function prepareAndroidTaskRecoveryFixture({
  call,
  operator,
  projectRoot,
  profile,
  worktree,
  executionHostId,
  onTerminal
}) {
  const title = 'Native QA recovery'
  const target = { worktree, expectedExecutionHostId: executionHostId }
  const task = z.object({ id: z.string(), revision: z.string() }).parse(
    await call('projectTask.create', {
      ...target,
      source: 'project',
      slug: 'native-qa-recovery',
      content: projectTaskTemplate({
        id: 'task-22222222-2222-4222-8222-222222222222',
        title,
        goal: 'Transfer genuine synthetic terminal ownership through the Android interface.'
      })
    })
  )
  await operator.call('projectTask.approve', { ...target, ...task })
  const script = join(projectRoot, 'recovery-terminal.cjs')
  writeFileSync(script, FORK_TASK_TERMINAL_FIXTURE)
  const args = [
    process.execPath,
    script,
    join(profile, 'cli', 'bin', 'orca'),
    profile,
    'await-transfer',
    title
  ]
  const created = z.object({ terminal: z.object({ handle: z.string() }) }).parse(
    await call('terminal.create', {
      worktree,
      title: 'Synthetic Android task owner (no model)',
      presentation: 'background',
      startupCommandDelivery: 'shell-ready',
      command: args.map(quotePosixShell).join(' ')
    })
  )
  onTerminal(created.terminal.handle)
  const claimed = join(projectRoot, 'claimed.json')
  const deadline = Date.now() + 45_000
  while (!existsSync(claimed)) {
    if (existsSync(join(projectRoot, 'receipt.json')) || Date.now() > deadline) {
      throw new Error('The isolated terminal did not claim the Android recovery card')
    }
    await new Promise((done) => setTimeout(done, 50))
  }
  const receipt = z
    .object({ attempt: z.string(), claimed: z.literal(true) })
    .parse(JSON.parse(readFileSync(claimed, 'utf8')))
  return { id: task.id, attempt: receipt.attempt, title }
}
