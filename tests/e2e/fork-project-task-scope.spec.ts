import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { expect, test } from './helpers/orca-app'
import { createRestartSession } from './helpers/orca-restart'
import { selectAllTaskProjects, selectTaskProject } from './helpers/task-project-picker'
import { projectTaskTemplate } from '../../src/shared/project-task-template'
import {
  launchHeadlessPairedRuntimeHost,
  type HeadlessPairedRuntimeHost
} from './helpers/headless-paired-runtime-host'
import { selectPairedRuntimeEnvironment } from './helpers/paired-client-runtime-environment'
import { getOrcaElectronLaunchArgs } from './helpers/electron-launch-args'
import type { ElectronApplication, Page, TestInfo } from '@stablyai/playwright-test'

const executablePath = process.env.ORCA_FORK_AUDIT_ELECTRON
test.skip(!executablePath, 'Explicit isolated background Electron required')
test.use({ trace: 'off', screenshot: 'off' })

async function checkHostReconnect(page: Page, testInfo: TestInfo) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'orca-task-reconnect-')))
  let host: HeadlessPairedRuntimeHost | undefined
  try {
    host = await launchHeadlessPairedRuntimeHost({
      executablePath,
      electronArgs: getOrcaElectronLaunchArgs(
        path.join(process.cwd(), 'out', 'main', 'index.js'),
        false
      ),
      pinnedServePort: true
    })
    const group = await host.client.call<{ group: { id: string } }>('projectGroup.create', {
      name: 'Reconnect project',
      parentPath: root
    })
    const folder = await host.client.call<{ folderWorkspace: { id: string } }>(
      'folderWorkspace.create',
      { projectGroupId: group.result.group.id, folderPath: root, name: 'Reconnect project' }
    )
    const worktree = `folder:${folder.result.folderWorkspace.id}`
    const target = await host.client.call('projectTask.target', { worktree })
    const { executionHostId } = z.object({ executionHostId: z.string() }).parse(target.result)
    await host.client.call('projectTask.init', {
      worktree,
      expectedExecutionHostId: executionHostId
    })
    await host.client.call('projectTask.create', {
      worktree,
      expectedExecutionHostId: executionHostId,
      source: 'project',
      slug: 'reconnect',
      content: projectTaskTemplate({
        id: 'task-44444444-4444-4444-8444-444444444444',
        title: 'Remote retained plan'
      })
    })
    const environmentId = await selectPairedRuntimeEnvironment(page, {
      name: 'Reconnect test host',
      pairingUrl: host.offer.pairingUrl,
      reusedProfile: false
    })
    await page.evaluate(async () => {
      await window.__store!.getState().setActiveRuntimeEnvironmentPreference(null)
      window.__store!.getState().setActiveView('tasks')
    })
    await selectAllTaskProjects(page)
    const refresh = page.getByRole('button', { name: 'Refresh', exact: true })
    const remote = page.getByRole('button', { name: /Remote retained plan.*Plan to refine/ })
    await refresh.click()
    await expect(remote).toBeVisible({ timeout: 30000 })
    await host.restartServeProcess({
      betweenProcesses: async () => {
        await refresh.click()
        await expect(
          page.getByRole('button', { name: /Shared plan.*Beta project.*Plan approved/ })
        ).toBeVisible()
        await expect(page.getByText(/Cannot reach this host.*Reconnect/).first()).toBeVisible({
          timeout: 30000
        })
        await expect(remote).toBeVisible()
        await page.screenshot({
          path: testInfo.outputPath('task-host-unavailable.png'),
          animations: 'disabled'
        })
      }
    })
    await expect(async () => {
      await page.evaluate(
        async (id) => window.__store!.getState().refreshRuntimeEnvironmentStatus(id),
        environmentId
      )
      await refresh.click()
      await expect(page.getByText(/Cannot reach this host.*Reconnect/)).toHaveCount(0, {
        timeout: 3000
      })
      await expect(remote).toBeVisible()
    }).toPass({ timeout: 45000 })
    await remote.click()
    await expect(page.getByRole('region', { name: 'Project task detail' })).toContainText(
      'Remote retained plan'
    )
    await page
      .getByRole('dialog', { name: 'Remote retained plan', exact: true })
      .getByRole('button', { name: 'Close', exact: true })
      .click()
    await page.screenshot({
      path: testInfo.outputPath('task-host-reconnected.png'),
      animations: 'disabled'
    })
  } finally {
    try {
      await host?.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

test('all projects keeps two identically named tasks separate and selects projects instead of branches', async ({
  testRepoPath
}, testInfo) => {
  test.setTimeout(180000)
  expect(testRepoPath).toBeTruthy()
  const roots = ['Alpha', 'Beta'].map(() =>
    realpathSync(mkdtempSync(path.join(tmpdir(), 'orca-project-scope-')))
  )
  const session = createRestartSession(testInfo, {
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_TELEMETRY_DISABLED: '1',
    ORCA_DIAGNOSTICS_DISABLED: '1'
  })
  let app: ElectronApplication | undefined
  try {
    const launched = await session.launch({ executablePath })
    app = launched.app
    const page = launched.page
    await page.waitForFunction(() => window.__store?.getState().workspaceSessionReady === true)
    await page.evaluate(
      async ({ roots, content }) => {
        const call = async (method: string, params: object) => {
          const response = await window.api.runtime.call({ method, params })
          if (!response.ok) {
            throw new Error(response.error.message)
          }
          return response.result
        }
        for (const [index, folderPath] of roots.entries()) {
          const group = await window.api.projectGroups.create({
            name: index ? 'Beta project' : 'Alpha project',
            parentPath: folderPath
          })
          const folder = await window.api.folderWorkspaces.create({
            projectGroupId: group.id,
            folderPath,
            name: 'Project home'
          })
          const worktree = `folder:${folder.id}`
          await call('projectTask.init', { worktree, expectedExecutionHostId: 'local' })
          await call('projectTask.create', {
            worktree,
            expectedExecutionHostId: 'local',
            source: 'project',
            slug: 'shared',
            content
          })
        }
        window.localStorage.removeItem('orca.projectTask.view.v2')
        await window.__store!.getState().fetchFolderWorkspaces({ runtimeEnvironmentId: null })
        window.__store!.getState().setActiveView('tasks')
      },
      {
        roots,
        content: projectTaskTemplate({
          id: 'task-33333333-3333-4333-8333-333333333333',
          title: 'Shared plan'
        })
      }
    )
    await expect(page.getByRole('heading', { name: 'Project tasks', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(page.getByRole('button', { name: /Shared plan.*Alpha project/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /Shared plan.*Beta project/ })).toBeVisible()
    await page.getByRole('button', { name: /Shared plan.*Beta project/ }).click()
    await expect(page.getByRole('region', { name: 'Project task detail' })).toBeVisible()
    await page.getByRole('button', { name: 'Approve plan', exact: true }).click()
    await page
      .getByRole('dialog', { name: 'Approve current plan' })
      .getByRole('button', { name: 'Confirm', exact: true })
      .click()
    await page
      .getByRole('dialog', { name: 'Shared plan', exact: true })
      .getByRole('button', { name: 'Close', exact: true })
      .click()
    await expect(
      page.getByRole('button', { name: /Shared plan.*Beta project.*Plan approved/ })
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: /Shared plan.*Alpha project.*Plan to refine/ })
    ).toBeVisible()
    await page.getByRole('button', { name: 'Task projects', exact: true }).click()
    await expect(page.getByRole('menuitemcheckbox', { name: 'Select all projects' })).toBeVisible()
    await expect(page.getByRole('menuitemcheckbox', { name: /refs\/heads\/main/ })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await selectTaskProject(page, /Alpha project/)
    await expect(page.getByRole('button', { name: /Shared plan.*Plan to refine/ })).toBeVisible()
    await expect(page.getByText(/ENOENT/)).toHaveCount(0)
    await page.getByText('How tasks work · file locations', { exact: true }).click()
    await expect(page.getByText(/Plans are ordinary task.md/)).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('project-scope.png') })
    await checkHostReconnect(page, testInfo)
  } finally {
    await session.dispose(app)
    for (const root of roots) {
      rmSync(root, { recursive: true, force: true })
    }
  }
})
