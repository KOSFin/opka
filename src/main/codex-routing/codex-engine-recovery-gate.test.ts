import { afterEach, expect, it, vi } from 'vitest'
import { CodexEngineAdmission } from './codex-engine-admission'
import { CodexEngineLifecycle } from './codex-engine-lifecycle'
import { CodexEngineRequestRecovery } from './codex-engine-request-recovery'
import { CodexEngineSessions } from './codex-engine-sessions'
import { engineHostFixture } from './codex-engine-host-fixture'

const fixtures: ReturnType<typeof engineHostFixture>[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const fixture of fixtures.splice(0)) {
    await fixture.cleanup()
  }
})
function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function fixture(queueTimeoutMs = 30) {
  const host = engineHostFixture()
  fixtures.push(host)
  const sessions = Reflect.get(host.host, 'sessions')
  const lifecycle = Reflect.get(host.host, 'lifecycle')
  if (!(sessions instanceof CodexEngineSessions) || !(lifecycle instanceof CodexEngineLifecycle)) {
    throw new Error('Synthetic recovery components are unavailable')
  }
  const drain = deferred()
  const admission = new CodexEngineAdmission(1000)
  const wait = vi.spyOn(sessions, 'waitForNonHeldRequests').mockImplementation(async (signal) => {
    await drain.promise
    signal.throwIfAborted()
  })
  const held = vi.spyOn(sessions, 'hasHeldRequests', 'get').mockReturnValue(true)
  const sessionState = vi
    .spyOn(sessions, 'readRecoveringSessionState')
    .mockImplementation((token) => token === 'affected')
  const release = vi.spyOn(sessions, 'releaseHeldRequestsAfterEngineExit').mockResolvedValue()
  const stop = vi.spyOn(lifecycle, 'stop').mockResolvedValue()
  const start = vi.spyOn(lifecycle, 'start').mockResolvedValue()
  const transition = vi.fn(
    (parent: AbortSignal, operation: (signal: AbortSignal) => Promise<void>) =>
      admission.run(parent, operation)
  )
  const connection = host.host.readConnection(host.a.id)
  if (!connection) {
    throw new Error('Synthetic recovery connection is unavailable')
  }
  const recovery = new CodexEngineRequestRecovery({
    queueTimeoutMs,
    sessions,
    lifecycle,
    connections: () => [connection],
    accounts: () => [],
    closing: () => false,
    transition
  })
  return { recovery, drain, admission, wait, stop, start, transition, sessionState, held, release }
}

it('bounds only affected callers while dozens of independent admissions continue through a stuck drain', async () => {
  const f = fixture()
  f.recovery.request()
  const queued = f.recovery.waitForReady(new AbortController().signal, 'affected')
  const rejected = expect(queued).rejects.toMatchObject({ code: 'RECOVERY_QUEUE_TIMEOUT' })
  await Promise.all(
    Array.from({ length: 32 }, (_, i) =>
      f.recovery.waitForReady(new AbortController().signal, `independent-${i}`)
    )
  )
  await rejected
  expect(f.recovery.phase).toBe('waiting-for-idle')
  expect(f.transition).not.toHaveBeenCalled()
  expect(f.stop).not.toHaveBeenCalled()
  f.drain.resolve()
  await vi.waitFor(() => expect(f.recovery.phase).toBe('ready'))
  expect(f.start).toHaveBeenCalledOnce()
})

it('closes the independent admission gate before the exclusive transition and rechecks the drain', async () => {
  const f = fixture()
  const raced = deferred()
  f.wait
    .mockImplementationOnce(async () => {
      await f.drain.promise
    })
    .mockImplementationOnce(async () => {
      await raced.promise
    })
  f.recovery.request()
  await f.recovery.waitForReady(new AbortController().signal, 'independent-before')
  f.drain.resolve()
  await vi.waitFor(() => expect(f.transition).toHaveBeenCalledOnce())
  expect(f.recovery.phase).toBe('proving-exit')
  expect(f.admission.accepting).toBe(false)
  expect(f.wait).toHaveBeenCalledTimes(2)
  expect(f.stop).not.toHaveBeenCalled()
  let admitted = false
  const queued = f.recovery
    .waitForReady(new AbortController().signal, 'independent-during')
    .then(() => {
      admitted = true
    })
  await Promise.resolve()
  expect(admitted).toBe(false)
  raced.resolve()
  await queued
  expect(f.stop).toHaveBeenCalledOnce()
  expect(f.start).toHaveBeenCalledOnce()
  expect(f.admission.accepting).toBe(true)
})

it('cancels an affected waiter without replaying it or preventing later recovery', async () => {
  const f = fixture()
  f.recovery.request()
  const controller = new AbortController()
  const queued = f.recovery.waitForReady(controller.signal, 'affected')
  controller.abort()
  await expect(queued).rejects.toThrow('cancelled')
  await f.recovery.waitForReady(new AbortController().signal, 'independent')
  f.drain.resolve()
  await vi.waitFor(() => expect(f.recovery.phase).toBe('ready'))
  expect(f.start).toHaveBeenCalledOnce()
})

it('settles queued callers on restart failure without spawning a retry for an invalid session', async () => {
  const f = fixture()
  f.sessionState.mockImplementation((token) => (token === 'affected' ? true : undefined))
  f.start.mockRejectedValue(new Error('Synthetic restart failure'))
  f.recovery.request()
  const queued = f.recovery.waitForReady(new AbortController().signal, 'affected')
  const rejected = expect(queued).rejects.toThrow('remains fenced')
  f.drain.resolve()
  await rejected
  expect(f.recovery.failureCode).toBe('restart-failed')
  await f.recovery.waitForReady(new AbortController().signal, 'invalid')
  expect(f.start).toHaveBeenCalledOnce()
})

it('retains the need to restart when the drain is cancelled after releasing the held request', async () => {
  const f = fixture(5000)
  f.release.mockImplementationOnce(async () => {
    f.held.mockReturnValue(false)
    throw new Error('Synthetic idle-wait cancellation after held release')
  })
  f.recovery.request()
  const queued = f.recovery.waitForReady(new AbortController().signal, 'affected')
  const rejected = expect(queued).rejects.toThrow('remains fenced')
  f.drain.resolve()
  await rejected
  expect(f.start).not.toHaveBeenCalled()
  await f.recovery.waitForReady(new AbortController().signal, 'independent')
  expect(f.recovery.phase).toBe('ready')
  expect(f.stop).toHaveBeenCalledTimes(2)
  expect(f.start).toHaveBeenCalledOnce()
  expect(f.release).toHaveBeenCalledOnce()
})

it('does not stop the engine after shutdown cancels the healthy drain', async () => {
  const f = fixture()
  f.recovery.request()
  const queued = f.recovery.waitForReady(new AbortController().signal, 'affected')
  const rejected = expect(queued).rejects.toThrow('remains fenced')
  f.recovery.shutdown()
  f.drain.resolve()
  await rejected
  expect(f.recovery.failureCode).toBe('idle-wait-cancelled')
  expect(f.stop).not.toHaveBeenCalled()
  expect(f.start).not.toHaveBeenCalled()
})
