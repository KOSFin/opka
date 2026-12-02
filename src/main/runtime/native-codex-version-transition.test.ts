import { afterEach, expect, it } from 'vitest'
import {
  nativeRoutingFixture,
  nativePlanTurn,
  nativeLaunchId,
  nestedLaunchId,
  parentProof,
  nativeRoutingHooks
} from './native-codex-routing-launch-fixture'
import {
  prepareNativeCliAccountLaunch,
  releaseNativeCliAccountLaunch
} from './native-cli-account-launch'

const version = nativeRoutingHooks().version
const fixtures: Awaited<ReturnType<typeof nativeRoutingFixture>>[] = []
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.cleanup()
  }
})

it('qualifies only new launches while the old session survives upgrade, refusal and rollback', async () => {
  const f = await nativeRoutingFixture()
  fixtures.push(f)
  f.plans.add(nativeLaunchId)
  f.plans.add(nestedLaunchId)
  const request = {
    provider: 'codex' as const,
    codexExecutable: process.execPath,
    launchId: nativeLaunchId,
    parentTerminal: parentProof
  }
  const original = await prepareNativeCliAccountLaunch(f.runtime, request)
  expect(version).toHaveBeenCalledTimes(1)
  expect((await nativePlanTurn(original)).status).toBe(200)
  const assignment = f.db.listAccountPoolAssignments()[0]
  version.mockResolvedValue({ version: '0.172.0' })
  const upgraded = await prepareNativeCliAccountLaunch(f.runtime, {
    ...request,
    launchId: nestedLaunchId
  })
  expect(version).toHaveBeenCalledTimes(2)
  expect(upgraded.env.CODEX_HOME).toBe(original.env.CODEX_HOME)
  expect(f.db.listAccountPoolAssignments()).toEqual([assignment])
  expect((await nativePlanTurn(upgraded)).status).toBe(200)
  expect(f.db.listAccountPoolAssignments()).toHaveLength(2)
  await releaseNativeCliAccountLaunch(f.runtime, nestedLaunchId)
  expect(f.db.listAccountPoolAssignments()).toEqual([assignment])
  version.mockResolvedValue({ version: '0.173.0' })
  await expect(
    prepareNativeCliAccountLaunch(f.runtime, {
      ...request,
      launchId: nestedLaunchId
    })
  ).rejects.toMatchObject({ code: 'native_cli_unsupported' })
  expect(version).toHaveBeenCalledTimes(3)
  expect(f.db.listAccountPoolAssignments()).toEqual([assignment])
  version.mockResolvedValue({ version: '0.166.0' })
  const rollback = await prepareNativeCliAccountLaunch(f.runtime, {
    ...request,
    launchId: nestedLaunchId
  })
  expect(version).toHaveBeenCalledTimes(4)
  expect(rollback.env.CODEX_HOME).toBe(original.env.CODEX_HOME)
  expect((await nativePlanTurn(rollback)).status).toBe(200)
  expect((await nativePlanTurn(original, '2')).status).toBe(200)
  expect(version).toHaveBeenCalledTimes(4)
})
