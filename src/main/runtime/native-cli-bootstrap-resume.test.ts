import { afterEach, expect, it, vi } from 'vitest'
import { preparePtyAccountPoolLaunch } from '../ipc/pty/account-pool-launch'
import { removeEngineGrantConnection } from '../codex-routing/engine-grant-files'
import { usageAccountProvenance } from '../../shared/usage-account-provenance'
import { join } from 'node:path'
import {
  nativeRoutingFixture,
  nativeRoutingHooks,
  nativePlanTurn,
  nativeLaunchId,
  parentProof
} from './native-codex-routing-launch-fixture'
import { prepareNativeCliAccountLaunch } from './native-cli-account-launch'

const hooks = nativeRoutingHooks()
const fixtures: Awaited<ReturnType<typeof nativeRoutingFixture>>[] = []
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.cleanup()
  }
})

it.each(['inherited', 'manual B', 'manual A', 'foreign key', 'foreign incarnation'])(
  'handles a released bootstrap reservation with %s in the same shell',
  async (kind) => {
    const f = await nativeRoutingFixture()
    fixtures.push(f)
    f.plans.add(nativeLaunchId)
    const bootstrap = preparePtyAccountPoolLaunch({
      runtime: f.runtime,
      agent: 'codex',
      adopted: false,
      resume: false,
      wsl: false
    })
    if (!bootstrap) {
      throw new Error('Missing synthetic bootstrap')
    }
    bootstrap.bind('pty-native', false, false, 'incarnation-native')
    expect(bootstrap.assignment.accountId).toBe(f.a.id)
    bootstrap.release()
    expect(f.db.listAccountPoolAssignments()).toEqual([])
    if (kind === 'inherited') {
      removeEngineGrantConnection(join(f.directory, 'codex-routing'), f.a.id)
    }
    if (kind === 'foreign incarnation') {
      f.terminal.incarnation = 'successor'
      hooks.verify.mockReturnValue({
        hostScope: { kind: 'local' },
        terminalHandle: parentProof.terminalHandle,
        paneKey: parentProof.paneKey,
        processIncarnation: 'pty-native:successor',
        launchTokenHash: 'f'.repeat(64)
      })
    }
    const manual = kind === 'manual B' ? f.b : f.a
    const plan = await prepareNativeCliAccountLaunch(f.runtime, {
      provider: 'codex',
      codexExecutable: process.execPath,
      launchId: nativeLaunchId,
      parentTerminal: parentProof,
      accountId: manual.id,
      ...(kind === 'manual A'
        ? {}
        : {
            initialAssignmentOwnerKey:
              kind === 'foreign key' ? 'pty:foreign' : bootstrap.assignment.ownerKey
          })
    })
    expect(plan.poolId).toBe(kind === 'inherited' ? 'existing-roster' : null)
    expect((await nativePlanTurn(plan)).status).toBe(200)
    const selected = kind === 'inherited' ? f.b : manual
    expect(f.db.listAccountPoolAssignments()).toHaveLength(kind === 'inherited' ? 1 : 0)
    if (kind === 'inherited') {
      expect(f.db.listAccountPoolAssignments()[0].accountId).toBe(selected.id)
    }
    expect(f.stats.models[0]).toContain(selected.id.replaceAll('-', ''))
    expect(f.stats.models).toHaveLength(1)
  }
)

it('starts the next fresh turn on B after terminal type-only quota rejection in the same native session', async () => {
  let requests = 0
  const f = await nativeRoutingFixture({
    respond: async (_request, response) => {
      requests++
      if (requests !== 1) {
        return false
      }
      response.writeHead(429, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { type: 'usage_limit_reached' } }))
      return true
    }
  })
  fixtures.push(f)
  f.plans.add(nativeLaunchId)
  f.installation.recordQuotaFailure = vi.fn(() => {
    f.snapshot.rateLimits.codex = {
      provider: 'codex',
      status: 'unavailable',
      session: null,
      weekly: null,
      updatedAt: 0,
      error: 'Synthetic confirmed quota',
      usageMetadata: {
        authProvenance: usageAccountProvenance('host', f.a.id),
        confirmedProviderFailure: {
          kind: 'quota-exhausted',
          code: 'usage_limit_reached',
          observedAt: Date.now(),
          quotaIdentity: f.a.providerAccountId
        }
      }
    }
    return true
  })
  const plan = await prepareNativeCliAccountLaunch(f.runtime, {
    provider: 'codex',
    codexExecutable: process.execPath,
    launchId: nativeLaunchId,
    parentTerminal: parentProof
  })
  expect((await nativePlanTurn(plan)).status).toBe(429)
  expect(f.stats.models).toHaveLength(1)
  expect(f.installation.recordQuotaFailure).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      accountId: f.a.id,
      quotaIdentity: f.a.providerAccountId,
      code: 'usage_limit_reached'
    })
  )
  expect(f.stats.models[0]).toContain(f.a.id.replaceAll('-', ''))
  expect((await nativePlanTurn(plan, '2')).status).toBe(200)
  expect(f.stats.models).toHaveLength(2)
  expect(f.stats.models[1]).toContain(f.b.id.replaceAll('-', ''))
  expect(f.db.listAccountPoolAssignments()).toHaveLength(1)
  expect(f.db.listAccountPoolAssignments()[0].accountId).toBe(f.b.id)
})
