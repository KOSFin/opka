import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { z } from 'zod'
import { projectTaskTemplate } from '../../src/shared/project-task-template.ts'
import { quotePosixShell } from '../../src/shared/shell-argument-quoting.ts'
import {
  FORK_TASK_TERMINAL_FIXTURE,
  FORK_TASK_FILTERED_CODEX_FIXTURE
} from '../../tests/e2e/helpers/fork-task-terminal-fixture.ts'
import { PROJECT_TASK_PROJECT_AGENTS_CAPABILITY } from '../../src/shared/project-task-delegation.ts'

export async function setProjectAgentsPolicy(operator, target, expectedGeneration, grant) {
  const socket = await operator.openSocket()
  const call = async (method, params) => {
    const id = randomUUID()
    socket.send(id, method, params)
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      const frame = socket.frames.find((entry) => entry.id === id)
      if (frame) {
        if (!frame.ok) {
          throw new Error(`${method} refused: ${frame.error?.code}`)
        }
        return frame.result
      }
      await new Promise((done) => setTimeout(done, 20))
    }
    throw new Error(`${method} timed out`)
  }
  try {
    const scope = { ...target, capability: PROJECT_TASK_PROJECT_AGENTS_CAPABILITY }
    const proposal = z
      .object({ id: z.string(), digest: z.string() })
      .parse(await call('projectTask.policy.propose', { ...scope, expectedGeneration, grant }))
    await call('projectTask.policy.confirm', {
      ...scope,
      proposal: proposal.id,
      digest: proposal.digest,
      requestId: randomUUID()
    })
  } finally {
    socket.close()
  }
}

export async function prepareAndroidTaskRecoveryFixture({
  call,
  operator,
  projectRoot,
  profile,
  worktree,
  executionHostId,
  onTerminal,
  afterRestart = false
}) {
  const title = afterRestart ? 'Native QA restarted recovery' : 'Native QA recovery'
  const secondTitle = afterRestart
    ? 'Native QA restarted second card'
    : 'Native QA delegated second card'
  const slug = afterRestart ? 'native-qa-restarted' : 'native-qa'
  const target = { worktree, expectedExecutionHostId: executionHostId }
  if (!afterRestart) {
    await setProjectAgentsPolicy(operator, target, 0, { mode: 'project-agents' })
  }
  const task = z.object({ id: z.string(), revision: z.string() }).parse(
    await call('projectTask.create', {
      ...target,
      source: 'project',
      slug: `${slug}-recovery`,
      content: projectTaskTemplate({
        id: afterRestart ? `task-${randomUUID()}` : 'task-22222222-2222-4222-8222-222222222222',
        title,
        goal: 'Transfer genuine synthetic terminal ownership through the Android interface.'
      })
    })
  )
  await call('projectTask.create', {
    ...target,
    source: 'project',
    slug: `${slug}-delegated-second`,
    content: projectTaskTemplate({
      id: afterRestart ? `task-${randomUUID()}` : 'task-33333333-3333-4333-8333-333333333333',
      title: secondTitle,
      goal: 'Approve and claim a second new card without another owner confirmation.'
    })
  })
  const receipt = z
    .object({
      attempt: z.string(),
      claimed: z.literal(true),
      delegated: z.literal(true),
      twoNewCards: z.literal(true),
      staleDenied: z.literal(true),
      unboundDenied: z.literal(true)
    })
    .parse(
      await runDelegatedTerminalFixture({
        call,
        projectRoot,
        profile,
        worktree,
        onTerminal,
        title,
        secondTitle,
        mode: 'delegated-await-transfer'
      })
    )
  return { id: task.id, attempt: receipt.attempt, title, delegatedApprovalProof: receipt }
}

export async function runDelegatedTerminalFixture({
  call,
  projectRoot,
  profile,
  worktree,
  onTerminal,
  title,
  secondTitle,
  mode
}) {
  for (const filename of ['claimed.json', 'receipt.json', 'denied.json']) {
    rmSync(join(projectRoot, filename), { force: true })
  }
  const script = join(projectRoot, 'recovery-terminal.cjs')
  writeFileSync(script, FORK_TASK_TERMINAL_FIXTURE)
  const args = [script, join(profile, 'cli', 'bin', 'orca'), profile, mode, title, secondTitle]
  const bin = join(projectRoot, 'fixture-bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node\n${FORK_TASK_FILTERED_CODEX_FIXTURE}`, {
    mode: 0o755
  })
  const fixturePath = [bin, dirname(process.execPath), process.env.PATH ?? ''].join(delimiter)
  const agentArgs = args.map(quotePosixShell).join(' ')
  const created = z.object({ terminal: z.object({ handle: z.string() }) }).parse(
    await call('terminal.create', {
      worktree,
      title: 'Synthetic Android task owner (no model)',
      launchAgent: 'codex',
      launchConfig: { agentCommand: 'codex', agentArgs, agentEnv: {} },
      presentation: 'background',
      env: { PATH: fixturePath },
      startupCommandDelivery: 'shell-ready',
      command: `PATH=${quotePosixShell(fixturePath)} codex ${agentArgs}`
    })
  )
  onTerminal(created.terminal.handle)
  const claimed = join(
    projectRoot,
    mode.startsWith('delegated-denied-') ? 'denied.json' : 'claimed.json'
  )
  const deadline = Date.now() + 45_000
  while (!existsSync(claimed)) {
    const failure = join(projectRoot, 'receipt.json')
    if (existsSync(failure)) {
      const { message } = z
        .object({ message: z.string() })
        .parse(JSON.parse(readFileSync(failure, 'utf8')))
      throw new Error(`Synthetic delegated CLI failed: ${message}`)
    }
    if (Date.now() > deadline) {
      throw new Error('The isolated terminal did not claim the Android recovery card')
    }
    await new Promise((done) => setTimeout(done, 50))
  }
  return JSON.parse(readFileSync(claimed, 'utf8'))
}
